/**
 * The runner's reliability guarantees.
 *
 * Every assertion here corresponds to a live defect in the action system this
 * replaces, so these are regression tests for behaviour that shipped broken:
 * one throw aborted the rest of the list and was then swallowed while the move
 * reported success; nothing timed out, so a hung webhook held the task lock
 * until a restart; and no run was recorded anywhere, so "did it run" had no
 * answer.
 *
 * Driven through a test registry rather than the real adapters, so the
 * guarantees are exercised without a PTY, a network, or a database.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AGENT_PAUSED_REASON, runAutomations } from '../../src/main/automations/automation-runner';
import { AutomationRegistry } from '../../src/main/automations/automation-registry';
import { sendMessageAdapter } from '../../src/main/automations/adapters/send-message';
import {
  AutomationPermanentError,
  AutomationRetryableError,
} from '../../src/main/automations/shared/automation-errors';
import { AUTOMATION_MANIFEST } from '../../src/shared/automations/automation-manifest';
import type { AutomationAdapter, AutomationContext } from '../../src/main/automations/shared/automation-adapter';
import type { AutomationRunRepository } from '../../src/main/db/repositories/automation-run-repository';
import type { AutomationRunStatus, ColumnAutomation, Swimlane, Task } from '../../src/shared/types';

// --- fixtures -------------------------------------------------------------

const COLUMN: Swimlane = {
  id: 'lane-executing',
  name: 'Executing',
  description: null,
  role: null,
  position: 1,
  color: '#3b82f6',
  icon: null,
  is_archived: false,
  is_ghost: false,
  permission_mode: null,
  auto_spawn: true,
  auto_command: null,
  auto_command_mode: 'immediate',
  plan_exit_target_id: null,
  agent_override: null,
  model_override: null,
  effort_override: null,
  handoff_context: false,
  session_target: 'main',
  session_spawn_strategy: 'create_or_resume',
  created_at: '2026-01-01T00:00:00.000Z',
};

function task(overrides: Partial<Task> = {}): Task {
  return { id: 'task-1', title: 'A task', session_id: 'session-1', ...overrides } as Task;
}

function automation(overrides: Partial<ColumnAutomation> = {}): ColumnAutomation {
  return {
    id: 'a1',
    swimlane_id: COLUMN.id,
    name: 'Ping',
    type: 'webhook',
    trigger: 'enter',
    position: 0,
    enabled: true,
    config: {},
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Records what the runner wrote, so the assertions read like the run log. */
function fakeRuns() {
  const rows: Array<{ id: string; status: AutomationRunStatus; detail: string | null; attempts: number }> = [];
  const repository = {
    start: (input: { id: string }) => {
      rows.push({ id: input.id, status: 'running', detail: null, attempts: 0 });
    },
    finish: (id: string, status: AutomationRunStatus, detail: string | null, attempts = 1) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (row) Object.assign(row, { status, detail, attempts });
    },
    recordSkipped: (input: { id: string }, reason: string) => {
      rows.push({ id: input.id, status: 'skipped', detail: reason, attempts: 0 });
    },
    recordDeliveredByCaller: (input: { id: string }, detail: string) => {
      rows.push({ id: input.id, status: 'succeeded', detail, attempts: 1 });
    },
  };
  return { rows, repository: repository as unknown as AutomationRunRepository };
}

function context(overrides: Partial<AutomationContext> = {}): Omit<AutomationContext, 'runId' | 'signal'> {
  return {
    task: task(),
    column: COLUMN,
    fromColumn: null,
    toColumn: COLUMN,
    trigger: 'enter',
    cwd: '/mock/worktree',
    projectId: 'project-1',
    projectPath: '/mock/project',
    projectName: 'Mock',
    templateVars: { title: 'A task', toColumn: 'Executing' },
    sessionHost: { spawn: vi.fn(), kill: vi.fn(), on: vi.fn(), off: vi.fn() },
    deliverToAgent: vi.fn(async () => {}),
    showNotification: vi.fn(),
    ...overrides,
  } as Omit<AutomationContext, 'runId' | 'signal'>;
}

/** A stand-in adapter whose behaviour each test picks. */
function testAdapter(
  id: 'webhook' | 'run_script' | 'send_message' | 'notify',
  execute: AutomationAdapter['execute'],
  manifestOverrides: Partial<(typeof AUTOMATION_MANIFEST)['webhook']> = {},
): AutomationAdapter {
  return {
    id,
    manifest: { ...AUTOMATION_MANIFEST[id], ...manifestOverrides },
    describe: () => 'test',
    execute,
  };
}

function registryOf(...adapters: AutomationAdapter[]): AutomationRegistry {
  const registry = new AutomationRegistry();
  for (const adapter of adapters) registry.register(adapter);
  return registry;
}

// --- tests ----------------------------------------------------------------

describe('one row failing', () => {
  it('does not stop the rest of the list', async () => {
    const order: string[] = [];
    const { rows, repository } = fakeRuns();
    const registry = registryOf(
      testAdapter('webhook', async () => {
        order.push('webhook');
        throw new AutomationPermanentError('example.com answered HTTP 404.');
      }),
      testAdapter('notify', async () => {
        order.push('notify');
        return { detail: 'Shown' };
      }),
    );

    const summary = await runAutomations({
      automations: [automation({ id: 'a1', type: 'webhook' }), automation({ id: 'a2', type: 'notify', name: 'Tell me' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    expect(order).toEqual(['webhook', 'notify']);
    expect(summary.outcomes.map((outcome) => outcome.status)).toEqual(['failed', 'succeeded']);
    expect(summary.failures).toHaveLength(1);
    expect(summary.failures[0].name).toBe('Ping');
    expect(rows.map((row) => row.status)).toEqual(['failed', 'succeeded']);
    expect(rows[0].detail).toBe('example.com answered HTTP 404.');
  });

  it('never throws out of the runner for the automation sake', async () => {
    const { repository } = fakeRuns();
    const registry = registryOf(testAdapter('webhook', async () => {
      throw new Error('boom');
    }));

    await expect(runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    })).resolves.toBeDefined();
  });
});

describe('budgets', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('stops a row that outlives its adapter budget, and records it', async () => {
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter(
      'webhook',
      (_config, runContext) => new Promise((_resolve, reject) => {
        runContext.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      { timeoutMs: 1000, retry: null },
    ));

    const run = runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    await vi.advanceTimersByTimeAsync(1500);
    const summary = await run;

    expect(summary.outcomes[0].status).toBe('failed');
    expect(rows[0].detail).toMatch(/Gave up after 1s/);
  });

  it('caps an exit group so a slow row cannot hold the short lock', async () => {
    const { rows, repository } = fakeRuns();
    // The first row eats the whole group budget; the second must not run.
    const slow = registryOf(
      testAdapter('webhook', (_config, runContext) => new Promise((_resolve, reject) => {
        runContext.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }), { timeoutMs: 30_000, retry: null }),
      testAdapter('notify', async () => ({ detail: 'Shown' })),
    );

    const run = runAutomations({
      automations: [
        automation({ id: 'a1', type: 'webhook', trigger: 'exit' }),
        automation({ id: 'a2', type: 'notify', name: 'Tell me', trigger: 'exit' }),
      ],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: repository,
      signal: new AbortController().signal,
      registry: slow,
      groupBudgetMs: 500,
    });

    await vi.advanceTimersByTimeAsync(1000);
    const summary = await run;

    expect(summary.outcomes[0].status).toBe('failed');
    expect(summary.outcomes[1].status).toBe('skipped');
    expect(rows[1].detail).toBe('Exit automations are capped so the board stays responsive.');
  });
});

describe('retry', () => {
  it('retries a retryable failure up to the manifest attempts', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter('webhook', async () => {
      attempts += 1;
      if (attempts < 3) throw new AutomationRetryableError('example.com answered HTTP 503.');
      return { detail: 'HTTP 200' };
    }));

    const run = runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const summary = await run;
    vi.useRealTimers();

    expect(attempts).toBe(3);
    expect(summary.outcomes[0].status).toBe('succeeded');
    expect(rows[0].attempts).toBe(3);
  });

  it('does not retry a permanent failure, however many attempts are allowed', async () => {
    let attempts = 0;
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter('webhook', async () => {
      attempts += 1;
      throw new AutomationPermanentError('example.com answered HTTP 404.');
    }));

    await runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    // Retrying a 404 three times just fails three times more slowly.
    expect(attempts).toBe(1);
    expect(rows[0].attempts).toBe(1);
  });

  it('never retries an adapter whose manifest declares no policy', async () => {
    let attempts = 0;
    const { repository } = fakeRuns();
    const registry = registryOf(testAdapter('run_script', async () => {
      attempts += 1;
      throw new AutomationRetryableError('transient');
    }));

    await runAutomations({
      automations: [automation({ type: 'run_script' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    // A half-run script is not safe to repeat, whatever the error claims.
    expect(attempts).toBe(1);
  });
});

describe('the agent', () => {
  it('starts before the first row that needs it, exactly once', async () => {
    const startAgent = vi.fn(async () => {});
    const { repository } = fakeRuns();
    const registry = registryOf(
      testAdapter('run_script', async () => ({ detail: 'exit 0' })),
      testAdapter('send_message', async () => ({ detail: 'Delivered' })),
    );

    const summary = await runAutomations({
      automations: [
        automation({ id: 'a1', type: 'run_script', name: 'Setup' }),
        automation({ id: 'a2', type: 'send_message', name: 'Review' }),
        automation({ id: 'a3', type: 'send_message', name: 'And again', position: 2 }),
      ],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
      startAgent,
    });

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(summary.startedAgent).toBe(true);
    expect(summary.outcomes.map((outcome) => outcome.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
  });

  it('does not start one when a session is already attached', async () => {
    const startAgent = vi.fn(async () => {});
    const { repository } = fakeRuns();
    const registry = registryOf(testAdapter('send_message', async () => ({ detail: 'Delivered' })));

    const summary = await runAutomations({
      automations: [automation({ type: 'send_message' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
      startAgent,
    });

    expect(startAgent).not.toHaveBeenCalled();
    expect(summary.startedAgent).toBe(false);
  });

  it('skips an agent-needing exit row, because an exit cannot start an agent', async () => {
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter('send_message', async () => ({ detail: 'Delivered' })));

    const summary = await runAutomations({
      automations: [automation({ type: 'send_message', trigger: 'exit' })],
      column: COLUMN,
      context: context({ trigger: 'exit', task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
      // No startAgent on the exit path.
    });

    expect(summary.outcomes[0].status).toBe('skipped');
    // Worded for the fact rather than for this caller: a re-run reaches the
    // same branch with an ENTER row, where "an exit automation cannot start
    // one" read as plainly wrong to the user who asked for the re-run.
    expect(rows[0].detail).toMatch(/only a move into this column can start one/);
  });

  it('skips the rows that needed an agent that failed to start, and runs the rest', async () => {
    const { repository } = fakeRuns();
    const registry = registryOf(
      testAdapter('send_message', async () => ({ detail: 'Delivered' })),
      testAdapter('notify', async () => ({ detail: 'Shown' })),
    );

    const summary = await runAutomations({
      automations: [
        automation({ id: 'a1', type: 'send_message', name: 'Review' }),
        automation({ id: 'a2', type: 'notify', name: 'Tell me' }),
      ],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
      startAgent: async () => {
        throw new Error('claude CLI not found');
      },
    });

    expect(summary.outcomes[0].status).toBe('skipped');
    expect(summary.outcomes[0].detail).toMatch(/claude CLI not found/);
    expect(summary.outcomes[1].status).toBe('succeeded');
  });

  it('records every message row as not sent when the start withholds messages, and runs the rest', async () => {
    // A resume whose conversation the agent deleted starts over from a recap
    // that asks the agent to summarize and wait. The row whose message took
    // the prompt slot was not sent either, so it must not read "Sent".
    const sendExecute = vi.fn(async () => ({ detail: 'Sent' }));
    const { rows, repository } = fakeRuns();
    const registry = registryOf(
      testAdapter('send_message', sendExecute),
      testAdapter('notify', async () => ({ detail: 'Shown' })),
    );
    const withheld = 'Not sent. The agent\'s conversation had expired.';

    const summary = await runAutomations({
      automations: [
        automation({ id: 'a1', type: 'send_message', name: 'Review' }),
        automation({ id: 'a2', type: 'notify', name: 'Tell me', position: 1 }),
        automation({ id: 'a3', type: 'send_message', name: 'Follow up', position: 2 }),
      ],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
      startAgent: async () => ({ withholdMessages: withheld }),
    });

    expect(summary.startedAgent).toBe(true);
    expect(summary.outcomes.map((outcome) => outcome.status)).toEqual(['skipped', 'succeeded', 'skipped']);
    expect(rows.filter((row) => row.status === 'skipped').map((row) => row.detail)).toEqual([withheld, withheld]);
    expect(sendExecute).not.toHaveBeenCalled();
  });
});

describe('rows the column cannot run', () => {
  it('records the reason canColumnRun gave, rather than failing', async () => {
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter('send_message', async () => ({ detail: 'Delivered' })));

    const summary = await runAutomations({
      automations: [automation({ type: 'send_message' })],
      column: { ...COLUMN, auto_spawn: false },
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    expect(summary.outcomes[0].status).toBe('skipped');
    expect(rows[0].detail).toBe('Start an agent here is off.');
  });

  it('skips a type this build does not know instead of throwing', async () => {
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter('notify', async () => ({ detail: 'Shown' })));

    const summary = await runAutomations({
      automations: [automation({ type: 'webhook' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    expect(summary.outcomes[0].status).toBe('skipped');
    expect(rows[0].detail).toMatch(/does not know the automation type/);
  });
});

// A recovery move out of Done delivers nothing to the agent. The guard has to
// live in the runner: `deliverToAgent` is a silent no-op on that path, so
// letting the adapter run would record "Delivered" for a message nobody got.
describe('a recovery move out of Done', () => {
  it('records the message row as skipped rather than letting it report Delivered', async () => {
    const { rows, repository } = fakeRuns();
    const executed: string[] = [];
    const registry = registryOf(testAdapter('send_message', async () => {
      executed.push('send_message');
      return { detail: 'Delivered' };
    }));

    const summary = await runAutomations({
      automations: [automation({ type: 'send_message' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      suppressAgentMessages: true,
      registry,
    });

    expect(executed).toEqual([]);
    expect(summary.outcomes[0].status).toBe('skipped');
    expect(rows[0].detail).toBe('Restoring a task from Done does not message the agent. The next move does.');
  });

  it('still runs every row that does not need the agent', async () => {
    const { repository } = fakeRuns();
    const executed: string[] = [];
    const registry = registryOf(
      testAdapter('send_message', async () => { executed.push('send_message'); return { detail: 'Delivered' }; }),
      testAdapter('notify', async () => { executed.push('notify'); return { detail: 'Shown' }; }),
    );

    const summary = await runAutomations({
      automations: [automation({ id: 'a', type: 'send_message' }), automation({ id: 'b', type: 'notify' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      suppressAgentMessages: true,
      registry,
    });

    expect(executed).toEqual(['notify']);
    expect(summary.outcomes.map((outcome) => outcome.status)).toEqual(['skipped', 'succeeded']);
  });

  it('never starts the agent for a message it is going to skip', async () => {
    const { repository } = fakeRuns();
    let started = 0;
    const registry = registryOf(testAdapter('send_message', async () => ({ detail: 'Delivered' })));

    const summary = await runAutomations({
      automations: [automation({ type: 'send_message' })],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      suppressAgentMessages: true,
      startAgent: async () => { started += 1; },
      registry,
    });

    expect(started).toBe(0);
    expect(summary.startedAgent).toBe(false);
    expect(summary.outcomes[0].status).toBe('skipped');
  });
});

// #929. A move starts no paused agent the pause holds. The entry still runs the rows that
// need no agent, and the rows that need it wait for a Resume in this column.
describe('a move of a task whose agent is paused', () => {
  it('skips a row that needs the agent with the paused reason, and runs the rest', async () => {
    const { rows, repository } = fakeRuns();
    const executed: string[] = [];
    let started = 0;
    const registry = registryOf(
      testAdapter('send_message', async () => { executed.push('send_message'); return { detail: 'Delivered' }; }),
      testAdapter('notify', async () => { executed.push('notify'); return { detail: 'Shown' }; }),
    );

    const summary = await runAutomations({
      automations: [automation({ id: 'a', type: 'send_message' }), automation({ id: 'b', type: 'notify' })],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      agentPaused: true,
      startAgent: async () => { started += 1; },
      registry,
    });

    expect(executed).toEqual(['notify']);
    expect(started).toBe(0);
    expect(summary.outcomes.map((outcome) => outcome.status)).toEqual(['skipped', 'succeeded']);
    expect(rows[0].detail).toBe(AGENT_PAUSED_REASON);
  });

  it.each([
    ['paused, never asked', true, 0],
    ['not paused, asked', false, 1],
  ])('asks the Condition of a row that needs the agent only when it can run: %s', async (_label, agentPaused, expectedChecks) => {
    const { repository } = fakeRuns();
    const checkConditions = vi.fn(async () => ({ ok: true as const, answers: new Map() }));
    const registry = registryOf(testAdapter('send_message', async () => ({ detail: 'Delivered' })));

    await runAutomations({
      automations: [automation({ type: 'send_message', condition: 'The plan is approved.' })],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      agentPaused,
      checkConditions,
      registry,
    });

    expect(checkConditions).toHaveBeenCalledTimes(expectedChecks);
  });
});

// #1138: an immediate message follows a fresh spawn's task template in the
// opening, a deferred one waits for the template's turn. The spawn decides from
// the mode the runner hands it, so the real Send message adapter's answer must
// reach `startAgent` intact, interpolated, and only for a row that will run.
// What a user loses if it breaks: a deferred message typed into the template's
// turn, or a message with a Condition or Frequency limit sent with no check.
describe('the opening prompt a Send message row offers the agent start', () => {
  type StartAgent = NonNullable<Parameters<typeof runAutomations>[0]['startAgent']>;

  async function runRow(
    row: Partial<ColumnAutomation>,
    extra: { startAgent: StartAgent; conditionAnswers?: ReadonlyMap<string, { met: boolean; reason: string | null }>; priorRuns?: number },
  ): Promise<void> {
    const { repository } = fakeRuns();
    (repository as unknown as { countRuns: () => number }).countRuns = () => extra.priorRuns ?? 0;
    await runAutomations({
      automations: [automation({ type: 'send_message', ...row })],
      column: COLUMN,
      context: context({ task: task({ session_id: null }) }),
      runs: repository,
      signal: new AbortController().signal,
      startAgent: extra.startAgent,
      conditionAnswers: extra.conditionAnswers,
      registry: registryOf(sendMessageAdapter),
    });
  }

  it.each([
    ['immediate', { message: 'Review {{title}}', mode: 'immediate' }, { message: 'Review A task', mode: 'immediate' }],
    ['deferred', { message: 'Review {{title}}', mode: 'deferred' }, { message: 'Review A task', mode: 'deferred' }],
    ['unset, which reads as immediate', { message: 'Review {{title}}' }, { message: 'Review A task', mode: 'immediate' }],
  ])('hands over the interpolated message with its mode: %s', async (_label, config, expected) => {
    const startAgent = vi.fn<StartAgent>(async () => {});

    await runRow({ config }, { startAgent });

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(startAgent).toHaveBeenCalledWith(expected);
  });

  it('hands over nothing for a row with no message, so the start is still asked for', async () => {
    const startAgent = vi.fn<StartAgent>(async () => {});

    await runRow({ config: { message: '', mode: 'immediate' } }, { startAgent });

    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(startAgent).toHaveBeenCalledWith(undefined);
  });

  it('never offers a message whose Condition answered no, and starts no agent for it', async () => {
    const startAgent = vi.fn<StartAgent>(async () => {});

    await runRow(
      { config: { message: 'Ship it', mode: 'immediate' }, condition: 'The PR is ready.' },
      { startAgent, conditionAnswers: new Map([['a1', { met: false, reason: 'Not ready.' }]]) },
    );

    expect(startAgent).not.toHaveBeenCalled();
  });

  it('offers a message whose Condition answered yes', async () => {
    const startAgent = vi.fn<StartAgent>(async () => {});

    await runRow(
      { config: { message: 'Ship it', mode: 'immediate' }, condition: 'The PR is ready.' },
      { startAgent, conditionAnswers: new Map([['a1', { met: true, reason: null }]]) },
    );

    expect(startAgent).toHaveBeenCalledWith({ message: 'Ship it', mode: 'immediate' });
  });

  it('never offers a message whose Frequency limit is spent, and offers one with runs left', async () => {
    const spent = vi.fn<StartAgent>(async () => {});
    const remaining = vi.fn<StartAgent>(async () => {});
    const row = { config: { message: 'Ship it', mode: 'immediate' }, max_runs: 1 } as const;

    await runRow(row, { startAgent: spent, priorRuns: 1 });
    await runRow(row, { startAgent: remaining, priorRuns: 0 });

    expect(spent).not.toHaveBeenCalled();
    expect(remaining).toHaveBeenCalledWith({ message: 'Ship it', mode: 'immediate' });
  });
});

// An exit row's message on a move to To Do failed and held the move 13 s: the
// agent was killed right after the group, so nothing it was sent could matter.
describe('an exit group on a move that ends the agent', () => {
  const ENDING = 'Not sent: moving to To Do ends the agent, so it could not act on the message.';

  it('skips a row that needs the agent with the caller\'s reason, without running it, and runs the rest', async () => {
    const { rows, repository } = fakeRuns();
    const executed: string[] = [];
    const registry = registryOf(
      testAdapter('send_message', async () => { executed.push('send_message'); return { detail: 'Delivered' }; }),
      testAdapter('run_script', async () => { executed.push('run_script'); return { detail: 'Exited 0' }; }),
    );

    const summary = await runAutomations({
      automations: [automation({ id: 'a', type: 'send_message' }), automation({ id: 'b', type: 'run_script' })],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: repository,
      signal: new AbortController().signal,
      agentEndingReason: ENDING,
      registry,
    });

    expect(executed).toEqual(['run_script']);
    expect(summary.outcomes.map((outcome) => outcome.status)).toEqual(['skipped', 'succeeded']);
    // A skip is no failure, so no notice is raised and nothing waits on it.
    expect(summary.failures).toEqual([]);
    expect(rows[0].detail).toBe(ENDING);
  });

  it('carries the failed row\'s type on its failure outcome, which the exit notice reads', async () => {
    const { repository } = fakeRuns();
    const registry = registryOf(
      testAdapter('run_script', async () => { throw new AutomationPermanentError('The script exited 1.'); }),
    );

    const summary = await runAutomations({
      automations: [automation({ id: 'b', type: 'run_script', name: 'Cleanup' })],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: repository,
      signal: new AbortController().signal,
      agentEndingReason: ENDING,
      registry,
    });

    expect(summary.failures).toHaveLength(1);
    // Red: an outcome with no `type` leaves the notice unable to tell which kind of row failed.
    expect(summary.failures[0]).toMatchObject({ type: 'run_script', name: 'Cleanup', status: 'failed' });
  });

  it('never pays for a Condition on a row it is going to skip', async () => {
    const { repository } = fakeRuns();
    const checkConditions = vi.fn(async () => ({ ok: true as const, answers: new Map() }));
    const registry = registryOf(testAdapter('send_message', async () => ({ detail: 'Delivered' })));

    await runAutomations({
      automations: [automation({ type: 'send_message', condition: 'The design is signed off.' })],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: repository,
      signal: new AbortController().signal,
      agentEndingReason: ENDING,
      checkConditions,
      registry,
    });

    expect(checkConditions).not.toHaveBeenCalled();
  });
});

// The warm live-injection path delivers a column's FIRST message itself,
// bundled into the same keystroke burst as a `/model` or `/effort` change,
// because a live session should get one burst rather than two. It then runs the
// rest of the group through the runner, and this is what keeps the message from
// going out twice.
describe('rows the caller already delivered', () => {
  it('does not execute them, but still records that they ran', async () => {
    const { rows, repository } = fakeRuns();
    const executed: string[] = [];
    const registry = registryOf(
      testAdapter('send_message', async () => { executed.push('send_message'); return { detail: 'Delivered' }; }),
      testAdapter('notify', async () => { executed.push('notify'); return { detail: 'Shown' }; }),
    );

    const summary = await runAutomations({
      automations: [
        automation({ id: 'already-sent', type: 'send_message', name: 'Greet', position: 0 }),
        automation({ id: 'still-mine', type: 'notify', name: 'Tell me', position: 1 }),
      ],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      alreadyDelivered: new Map([['already-sent', 'run-already-sent']]),
      registry,
    });

    // Not executed: sending it here would put the message out twice.
    expect(executed).toEqual(['notify']);

    // But RECORDED. This used to write nothing at all, on the reasoning that
    // there was nothing to tell the user because it ran. That is backwards for
    // the most common automation anyone owns: a preview showed a column's
    // message firing correctly on a warm move and leaving NO run row, so its
    // last-run line stayed blank and `kangentic_get_automation_runs` answered
    // "did my message fire" with nothing at all. The log is the answer to that
    // question, so the row most boards actually have cannot be the one missing
    // from it.
    expect(rows).toHaveLength(2);
    const greeted = rows.find((row) => row.id === 'run-already-sent' || row.detail?.includes('with the move'));
    expect(greeted?.status).toBe('succeeded');
    // "Sent", not "Delivered", and it names who sent it: the confirmed outcome
    // arrives separately on the task's own auto-command channel. It does not
    // say keystrokes: a message with line breaks rides the move as a paste.
    expect(greeted?.detail).toBe('Sent with the move.');
    expect(summary.outcomes.map((outcome) => outcome.name).sort()).toEqual(['Greet', 'Tell me']);
  });

  it('runs the whole group when the set is empty', async () => {
    const { repository } = fakeRuns();
    const executed: string[] = [];
    const registry = registryOf(
      testAdapter('send_message', async () => { executed.push('send_message'); return { detail: 'Delivered' }; }),
      testAdapter('notify', async () => { executed.push('notify'); return { detail: 'Shown' }; }),
    );

    await runAutomations({
      automations: [
        automation({ id: 'one', type: 'send_message', position: 0 }),
        automation({ id: 'two', type: 'notify', position: 1 }),
      ],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    expect(executed).toEqual(['send_message', 'notify']);
  });
});

describe('the move being superseded', () => {
  it('rethrows, because that is the caller business and not a row failure', async () => {
    const controller = new AbortController();
    const { rows, repository } = fakeRuns();
    const registry = registryOf(testAdapter('webhook', async () => {
      controller.abort(new Error('superseded'));
      throw new Error('aborted');
    }));

    await expect(runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: controller.signal,
      registry,
    })).rejects.toThrow();

    expect(rows[0].status).toBe('interrupted');
  });
});

describe('template substitution', () => {
  it('escapes each value for the field it lands in', async () => {
    const seen: string[] = [];
    const { repository } = fakeRuns();
    const registry = registryOf(testAdapter('run_script', async (config) => {
      seen.push(config.script ?? '');
      return { detail: 'exit 0' };
    }));

    await runAutomations({
      automations: [automation({ type: 'run_script', config: { script: 'echo {{title}}' } })],
      column: COLUMN,
      context: context({ templateVars: { title: 'fix; rm -rf ~' } }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    // The shell metacharacters are stripped, so the value cannot chain a command.
    expect(seen[0]).toBe('echo fix rm -rf ~');
  });

  it('hands every adapter the SAME resolved variables', async () => {
    // Replaces the old "executeAction builds ONE shared templateVars for every
    // action type" test. That used to be incidental (one object built in a
    // switch); it is now structural, because executeTransition resolves the
    // variables once and the runner passes that object to every adapter. The
    // regression it guards is a base ref meaning one thing in a script and
    // another in a webhook.
    const seen: string[] = [];
    const { repository } = fakeRuns();
    const record = async (config: { script?: string; url?: string; title?: string }) => {
      seen.push(config.script ?? config.url ?? config.title ?? '');
      return { detail: 'ok' };
    };
    const registry = registryOf(
      testAdapter('run_script', async (config) => record(config)),
      testAdapter('webhook', async (config) => record(config)),
      testAdapter('notify', async (config) => record(config)),
    );

    await runAutomations({
      automations: [
        automation({ id: 'a1', type: 'run_script', name: 'Script', config: { script: '{{baseBranch}}' } }),
        automation({ id: 'a2', type: 'webhook', name: 'Hook', config: { url: 'https://x.test/{{baseBranch}}' } }),
        automation({ id: 'a3', type: 'notify', name: 'Tell me', config: { title: '{{baseBranch}}' } }),
      ],
      column: COLUMN,
      context: context({ templateVars: { baseBranch: 'develop' } }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    expect(seen).toEqual(['develop', 'https://x.test/develop', 'develop']);
  });

  it('leaves a value raw where the field says it may be', async () => {
    const seen: string[] = [];
    const { repository } = fakeRuns();
    const registry = registryOf(testAdapter('send_message', async (config) => {
      seen.push(config.message ?? '');
      return { detail: 'Delivered' };
    }));

    await runAutomations({
      automations: [automation({ type: 'send_message', config: { message: 'Fix {{title}}' } })],
      column: COLUMN,
      context: context({ templateVars: { title: 'the "quoted" bug & more' } }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    // Prose the agent reads as text: mangling it would be the bug.
    expect(seen[0]).toBe('Fix the "quoted" bug & more');
  });
});

/**
 * Three defects in the per-attempt loop, all of them invisible to the tests
 * above because each needs a RETRY or a non-default group budget to reach.
 */
describe('retry and budget accounting', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // `delayBeforeRetry` REJECTS when the move is superseded mid-backoff. It was
  // awaited as the last statement of the per-attempt `catch`, and a throw from
  // inside a catch is not caught by its own try, so it escaped the row loop and
  // the function without ever closing the row `runs.start` had opened. The row
  // sat at 'running' until the next boot's sweep marked it interrupted.
  it('closes the run row when the move is superseded during a retry backoff', async () => {
    const { rows, repository } = fakeRuns();
    const controller = new AbortController();
    let attempts = 0;
    const registry = registryOf(testAdapter('webhook', async () => {
      attempts += 1;
      throw new AutomationRetryableError('example.com answered HTTP 503.');
    }));

    const pending = runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: controller.signal,
      registry,
    });

    // Let the first attempt fail and park the row in its backoff sleep.
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    expect(rows[0].status).toBe('running');

    controller.abort();
    await expect(pending).rejects.toBeDefined();

    expect(rows[0].status).toBe('interrupted');
    expect(rows[0].detail).toBe('The move was superseded.');
  });

  // The attempt budget was computed ONCE per row, so every retry re-armed the
  // FULL budget and a retrying row could outlast the group cap it was measured
  // against. Recomputed per attempt, the second attempt gets only what is left.
  it('gives a retry only the budget the group has left, not a fresh full one', async () => {
    const { rows, repository } = fakeRuns();
    let attempts = 0;
    const registry = registryOf(testAdapter(
      'webhook',
      async (_config, adapterContext) => {
        attempts += 1;
        if (attempts === 1) {
          // Burn almost the whole 60s exit-group budget, then ask for a retry.
          await new Promise((resolve) => setTimeout(resolve, 58_000));
          throw new AutomationRetryableError('example.com answered HTTP 503.', 0);
        }
        // Needs 5s. Only ~2s of the group budget remain, so the fix cuts this
        // off; reusing the row-start budget would hand it a fresh 60s and let
        // it succeed.
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000);
          adapterContext.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
        return { detail: 'Sent' };
      },
      { timeoutMs: null },
    ));

    const pending = runAutomations({
      automations: [automation()],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: repository,
      signal: new AbortController().signal,
      registry,
    });

    await vi.advanceTimersByTimeAsync(70_000);
    await pending;

    expect(attempts).toBe(2);
    expect(rows[0].status).toBe('failed');
  });

  // `runAutomationAgain` documents that a re-run inherits neither the exit
  // group's short-lock cap nor Phase 3's spawn budget, but it called
  // `executeSingleAutomation` without a budget, so the runner fell back to the
  // trigger default and silently cut a re-run of an On exit row to 60s.
  it('honours an explicit group budget over the exit-trigger default', async () => {
    const { rows, repository } = fakeRuns();
    const slowAdapter = (): AutomationAdapter => testAdapter(
      'notify',
      async (_config, adapterContext) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 90_000);
          adapterContext.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
        return { detail: 'Shown' };
      },
      { timeoutMs: null },
    );

    const cutOff = runAutomations({
      automations: [automation({ type: 'notify' })],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(slowAdapter()),
    });
    await vi.advanceTimersByTimeAsync(95_000);
    await cutOff;
    expect(rows[0].status).toBe('failed');

    const second = fakeRuns();
    const allowed = runAutomations({
      automations: [automation({ type: 'notify' })],
      column: COLUMN,
      context: context({ trigger: 'exit' }),
      runs: second.repository,
      signal: new AbortController().signal,
      registry: registryOf(slowAdapter()),
      groupBudgetMs: 5 * 60_000,
    });
    await vi.advanceTimersByTimeAsync(95_000);
    await allowed;

    expect(second.rows[0].status).toBe('succeeded');
  });
});
