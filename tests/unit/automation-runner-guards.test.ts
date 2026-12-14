/**
 * The runner's guards and the group-ending row (#732, the Code Review loop).
 *
 * - **Frequency:** a row that has run its limit on the task is skipped, and a
 *   skip never counts toward the limit.
 * - **Text match:** the Condition kind checked in code against the agent's last
 *   line. A miss is a skip with the line it read, never a run, and never asks
 *   the Automation agent anything.
 * - **Condition:** the Automation agent's answer decides. A no is recorded as a
 *   skip with the reason, not a run, so the next trigger checks again; a yes
 *   rides the run row. A row whose Condition could not be checked is skipped
 *   with why. The group is checked ONCE, for every row that could run.
 * - **endsGroup:** a Move to column row that runs stops the list, because the
 *   task has left the column, and its own move must not read as the abort of
 *   the group that made it.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  runAutomations,
  CONDITION_CHECK_WAIT_MS,
  TEXT_MATCH_NO_TURN_REASON,
  textMatchNotMetReason,
  type ConditionCheckResult,
} from '../../src/main/automations/automation-runner';
import { frequencyLimitReason, hasCondition, hasFinalLine, hasGuard } from '../../src/main/automations/row-guards';
import { TEXT_MATCH_NO_REPLY_REASON, USER_TEXT_MATCH_UNREADABLE_REASON } from '../../src/shared/automations/final-line-match';
import { englishText } from '../../src/shared/i18n/english';
import { AutomationRegistry } from '../../src/main/automations/automation-registry';
import type { ConditionCheckLimits } from '../../src/main/automations/condition-check/condition-check';
import { AUTOMATION_MANIFEST, EXIT_GROUP_BUDGET_MS, USER_MESSAGES_UNREPORTED_REASON } from '../../src/shared/automations/automation-manifest';
import type { AutomationAdapter, AutomationContext } from '../../src/main/automations/shared/automation-adapter';
import type { AutomationRunRepository, RunConditionAnswer } from '../../src/main/db/repositories/automation-run-repository';
import type { AutomationRunStatus, AutomationType, ColumnAutomation, Swimlane, Task } from '../../src/shared/types';

const COLUMN = {
  id: 'lane-review',
  name: 'Code Review',
  role: null,
  position: 3,
  auto_spawn: true,
} as Swimlane;

function automation(overrides: Partial<ColumnAutomation> = {}): ColumnAutomation {
  return {
    id: 'a1',
    swimlane_id: COLUMN.id,
    name: 'Ping',
    type: 'webhook',
    trigger: 'turn_end',
    position: 0,
    enabled: true,
    config: {},
    condition: null,
    final_line: null,
    max_runs: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface RecordedRun {
  id: string;
  automationId: string;
  status: AutomationRunStatus;
  detail: string | null;
  condition: RunConditionAnswer | null;
  finalLine: { met: boolean; reason: string } | null;
}

interface StartedRun {
  id: string;
  automation: { id: string };
  condition?: RunConditionAnswer;
  finalLine?: { met: boolean; reason: string };
}

/** A run log that also answers `countRuns`, from runs seeded per automation. */
function fakeRuns(priorRuns: Record<string, number> = {}) {
  const rows: RecordedRun[] = [];
  const recorded = (input: StartedRun, status: AutomationRunStatus, detail: string | null): RecordedRun => ({
    id: input.id,
    automationId: input.automation.id,
    status,
    detail,
    condition: input.condition ?? null,
    finalLine: input.finalLine ?? null,
  });
  const repository = {
    start: (input: StartedRun) => {
      rows.push(recorded(input, 'running', null));
    },
    finish: (id: string, status: AutomationRunStatus, detail: string | null) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (row) Object.assign(row, { status, detail });
    },
    recordSkipped: (input: StartedRun, reason: string) => {
      rows.push(recorded(input, 'skipped', reason));
    },
    recordDeliveredByCaller: () => {},
    countRuns: (automationId: string) => (priorRuns[automationId] ?? 0)
      + rows.filter((row) => row.automationId === automationId && row.status !== 'skipped').length,
  };
  return { rows, repository: repository as unknown as AutomationRunRepository };
}

function context(trigger: AutomationContext['trigger'] = 'turn_end'): Omit<AutomationContext, 'runId' | 'signal'> {
  return {
    task: { id: 'task-1', title: 'A task', session_id: 'session-1' } as Task,
    column: COLUMN,
    fromColumn: null,
    toColumn: null,
    trigger,
    cwd: '/mock/worktree',
    projectId: 'project-1',
    projectPath: '/mock/project',
    projectName: 'Mock',
    templateVars: {},
    sessionHost: { getShell: async () => 'bash' },
    deliverToAgent: vi.fn(async () => {}),
    showNotification: vi.fn(),
  };
}

function adapter(id: AutomationType, execute: AutomationAdapter['execute']): AutomationAdapter {
  return { id, manifest: AUTOMATION_MANIFEST[id], describe: () => 'test', execute };
}

function registryOf(...adapters: AutomationAdapter[]): AutomationRegistry {
  const registry = new AutomationRegistry();
  for (const entry of adapters) registry.register(entry);
  return registry;
}

describe('Frequency', () => {
  it('skips a row that has run its limit on the task, and says so', async () => {
    const executed = vi.fn(async () => ({ detail: 'HTTP 204' }));
    const { rows, repository } = fakeRuns({ a1: 3 });
    await runAutomations({
      automations: [automation({ max_runs: 3 })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
    });
    expect(executed).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('skipped');
    expect(rows[0].detail).toBe('Already ran 3 times on this task, its limit.');
  });

  it('runs a row still under its limit', async () => {
    const executed = vi.fn(async () => ({ detail: 'HTTP 204' }));
    const { rows, repository } = fakeRuns({ a1: 2 });
    await runAutomations({
      automations: [automation({ max_runs: 3 })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
    });
    expect(executed).toHaveBeenCalledTimes(1);
    expect(rows[0].status).toBe('succeeded');
  });

  it('counts only runs, so a row with no limit and the helper agree', () => {
    const { repository } = fakeRuns({ a1: 1 });
    expect(frequencyLimitReason(automation({ max_runs: 1 }), repository, 'task-1')).toBe('Already ran once on this task, its limit.');
    expect(frequencyLimitReason(automation({ max_runs: null }), repository, 'task-1')).toBeNull();
    // A row built by hand without the column reads as no limit, never as one.
    const { max_runs: _omitted, ...withoutLimit } = automation();
    expect(frequencyLimitReason(withoutLimit as ColumnAutomation, repository, 'task-1')).toBeNull();
  });
});

describe('Condition', () => {
  it('runs a row whose Condition the agent answered yes, and records the answer', async () => {
    const executed = vi.fn(async () => ({ detail: 'HTTP 204' }));
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ condition: 'The review is clean' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      conditionAnswers: new Map([['a1', { met: true, reason: 'No findings were left.' }]]),
    });
    expect(executed).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'succeeded', condition: { met: true, reason: 'No findings were left.' } });
  });

  it('skips a row whose Condition the agent answered no, with the reason, and it is not a run', async () => {
    const executed = vi.fn(async () => ({ detail: 'HTTP 204' }));
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ condition: 'The review is clean', max_runs: 1 })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      conditionAnswers: new Map([['a1', { met: false, reason: 'Two findings need a decision.' }]]),
    });
    expect(executed).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      status: 'skipped',
      detail: 'Condition not met: Two findings need a decision.',
      condition: { met: false },
    });
    // A no spends nothing of the Frequency.
    expect(repository.countRuns('a1', 'task-1')).toBe(0);
  });

  it('checks the group once, only for rows that could run', async () => {
    const checkConditions = vi.fn(async (rows: ColumnAutomation[]) => ({
      ok: true as const,
      answers: new Map(rows.map((row) => [row.id, { met: true, reason: null }])),
    }));
    const { repository } = fakeRuns({ spent: 1 });
    await runAutomations({
      automations: [
        automation({ id: 'first', condition: 'One' }),
        automation({ id: 'plain' }),
        automation({ id: 'spent', condition: 'Two', max_runs: 1 }),
        automation({ id: 'second', condition: 'Three' }),
      ],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
      checkConditions,
    });
    expect(checkConditions).toHaveBeenCalledTimes(1);
    expect(checkConditions.mock.calls[0][0].map((row) => row.id)).toEqual(['first', 'second']);
  });

  it('skips a row with a Condition that could not be checked, and runs the others', async () => {
    const executed = vi.fn(async () => ({ detail: 'ok' }));
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ id: 'guarded', condition: 'Tests pass' }), automation({ id: 'plain' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      checkConditions: async () => ({ ok: false, reason: 'Set up an Automation agent in Settings > Workflows to check this condition.', cause: 'unavailable' }),
    });
    expect(executed).toHaveBeenCalledTimes(1);
    expect(rows.find((row) => row.automationId === 'guarded')).toMatchObject({
      status: 'skipped',
      detail: 'Set up an Automation agent in Settings > Workflows to check this condition.',
    });
    expect(rows.find((row) => row.automationId === 'plain')?.status).toBe('succeeded');
  });

  describe('a joined Condition: the column first message Evaluation (#1303)', () => {
    const joinedRow = automation({ id: 'first-message:lane-review', trigger: 'enter', condition: 'The task is small' });

    it('rides the group\'s one call, hands its answer back, and records no run for it', async () => {
      const checkConditions = vi.fn(async (rows: ColumnAutomation[]) => ({
        ok: true as const,
        answers: new Map(rows.map((row) => [row.id, { met: row.id !== joinedRow.id, reason: null }])),
      }));
      const onAnswer = vi.fn();
      const { rows, repository } = fakeRuns();
      await runAutomations({
        automations: [automation({ id: 'guarded', trigger: 'enter', condition: 'Tests pass' })],
        column: COLUMN,
        context: context('enter'),
        runs: repository,
        signal: new AbortController().signal,
        registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
        checkConditions,
        joinCondition: { row: joinedRow, onAnswer },
      });
      expect(checkConditions).toHaveBeenCalledTimes(1);
      expect(checkConditions.mock.calls[0][0].map((row) => row.id)).toEqual(['guarded', joinedRow.id]);
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ met: false, reason: null });
      expect(rows.map((row) => row.automationId)).toEqual(['guarded']);
    });

    it('makes the call for the joined Condition alone when no row of the group needs one', async () => {
      const checkConditions = vi.fn(async (rows: ColumnAutomation[]) => ({
        ok: true as const,
        answers: new Map(rows.map((row) => [row.id, { met: true, reason: 'Small' }])),
      }));
      const onAnswer = vi.fn();
      const executed = vi.fn(async () => ({ detail: 'ok' }));
      await runAutomations({
        automations: [automation({ id: 'plain', trigger: 'enter' })],
        column: COLUMN,
        context: context('enter'),
        runs: fakeRuns().repository,
        signal: new AbortController().signal,
        registry: registryOf(adapter('webhook', executed)),
        checkConditions,
        joinCondition: { row: joinedRow, onAnswer },
      });
      expect(checkConditions.mock.calls[0][0].map((row) => row.id)).toEqual([joinedRow.id]);
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ met: true, reason: 'Small' });
      // Handed over before the first row runs, so the opening is decided before any row delivers.
      expect(onAnswer.mock.invocationCallOrder[0]).toBeLessThan(executed.mock.invocationCallOrder[0]);
    });

    it('hands back null when the call could not be made', async () => {
      const onAnswer = vi.fn();
      await runAutomations({
        automations: [automation({ id: 'plain', trigger: 'enter' })],
        column: COLUMN,
        context: context('enter'),
        runs: fakeRuns().repository,
        signal: new AbortController().signal,
        registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
        checkConditions: async () => ({ ok: false, reason: 'No Automation agent.' }),
        joinCondition: { row: joinedRow, onAnswer },
      });
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith(null);
    });

    it.each([
      ['a paused agent', { agentPaused: true }],
      ['an ending agent', { agentEndingReason: 'The agent is ending.' }],
    ])('does not ask the joined Condition for %s, and never hands an answer back', async (_label, groupState) => {
      const checkConditions = vi.fn(async (rows: ColumnAutomation[]) => ({
        ok: true as const,
        answers: new Map(rows.map((row) => [row.id, { met: true, reason: null }])),
      }));
      const onAnswer = vi.fn();
      await runAutomations({
        automations: [automation({ id: 'guarded', trigger: 'enter', condition: 'Tests pass' })],
        column: COLUMN,
        context: context('enter'),
        runs: fakeRuns().repository,
        signal: new AbortController().signal,
        registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
        checkConditions,
        joinCondition: { row: joinedRow, onAnswer },
        ...groupState,
      });
      expect(checkConditions).toHaveBeenCalledTimes(1);
      expect(checkConditions.mock.calls[0][0].map((row) => row.id)).toEqual(['guarded']);
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it('makes no call at all for a paused group whose only Condition is the joined one', async () => {
      const checkConditions = vi.fn();
      const onAnswer = vi.fn();
      await runAutomations({
        automations: [automation({ id: 'plain', trigger: 'enter' })],
        column: COLUMN,
        context: context('enter'),
        runs: fakeRuns().repository,
        signal: new AbortController().signal,
        registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
        checkConditions,
        joinCondition: { row: joinedRow, onAnswer },
        agentPaused: true,
      });
      expect(checkConditions).not.toHaveBeenCalled();
      expect(onAnswer).not.toHaveBeenCalled();
    });
  });

  it('treats a blank or missing Condition as none', () => {
    expect(hasCondition({ condition: null })).toBe(false);
    expect(hasCondition({ condition: '   ' })).toBe(false);
    expect(hasCondition({} as { condition: string | null })).toBe(false);
    expect(hasCondition({ condition: 'Tests pass' })).toBe(true);
  });
});

describe('Text match', () => {
  const REPLY_READY = 'Typecheck and lint are clean.\n\n### Decisions made (0)\n\nNone.\n\n**Verdict: Ready**\n';

  it('runs a row whose last line matches, records what it read, and asks no agent', async () => {
    const executed = vi.fn(async () => ({ detail: 'Moved to Testing.' }));
    const checkConditions = vi.fn();
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ final_line: 'Verdict: Ready' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      agentReply: REPLY_READY,
      checkConditions,
    });
    expect(executed).toHaveBeenCalledTimes(1);
    expect(checkConditions).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      status: 'succeeded',
      finalLine: { met: true, reason: 'The final line reads "**Verdict: Ready**".' },
      condition: null,
    });
  });

  it('skips a row whose last line does not match, with the line it read, and it is not a run', async () => {
    const executed = vi.fn(async () => ({ detail: 'ok' }));
    const checkConditions = vi.fn();
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ final_line: 'Verdict: Blocked', max_runs: 1 })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      agentReply: REPLY_READY,
      checkConditions,
    });
    expect(executed).not.toHaveBeenCalled();
    expect(checkConditions).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      status: 'skipped',
      detail: 'Text match not met: The final line reads "**Verdict: Ready**".',
      finalLine: { met: false },
    });
    expect(repository.countRuns('a1', 'task-1')).toBe(0);
  });

  // #1078: a row on the user's message reads their message, never the agent's line, and fails
  // closed when the caller read none. The reason never quotes the user.
  describe('on the user\'s message', () => {
    const runUserRow = async (userMessage: Parameters<typeof runAutomations>[0]['userMessage']) => {
      const executed = vi.fn(async () => ({ detail: 'Moved to Planning.' }));
      const { rows, repository } = fakeRuns();
      await runAutomations({
        automations: [automation({ final_line: '*signed off*\n!*not signed off*', text_match_source: 'user' })],
        column: COLUMN,
        context: context(),
        runs: repository,
        signal: new AbortController().signal,
        registry: registryOf(adapter('webhook', executed)),
        // The agent's own line names the phrase: it must not count.
        agentReply: 'To sign off, type signed off or move the card to Planning.',
        userMessage,
      });
      return { executed, rows };
    };

    it('runs when the user\'s message matches', async () => {
      const { executed, rows } = await runUserRow({ readable: true, messages: ['Design is signed off'] });
      expect(executed).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ status: 'succeeded', finalLine: { met: true } });
      expect(JSON.stringify(rows[0])).not.toContain('Design is signed off');
    });

    it('never runs on the agent\'s line alone', async () => {
      const { executed } = await runUserRow({ readable: true, messages: [] });
      expect(executed).not.toHaveBeenCalled();
    });

    it('skips, not met, when the user\'s message rules it out', async () => {
      const { executed, rows } = await runUserRow({ readable: true, messages: ['not signed off yet'] });
      expect(executed).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({ status: 'skipped' });
    });

    it('fails closed when the turn could not be read, or the caller read nothing', async () => {
      for (const read of [{ readable: false as const }, undefined]) {
        const { executed, rows } = await runUserRow(read);
        expect(executed).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ status: 'skipped' });
      }
    });
  });

  it('reads a reply that could not be read as not met, with why', async () => {
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ final_line: 'Verdict: Ready' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
      agentReply: null,
    });
    expect(rows[0]).toMatchObject({ status: 'skipped', detail: `Text match not met: ${TEXT_MATCH_NO_REPLY_REASON}` });
  });

  it('runs a ! row on any other last line, and skips it on the line it rules out', async () => {
    const executed = vi.fn(async () => ({ detail: 'Sent.' }));
    const { rows, repository } = fakeRuns();
    const run = (agentReply: string | null) => runAutomations({
      automations: [automation({ final_line: '!Design: waiting on you' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      agentReply,
    });

    await run(REPLY_READY);
    await run('The canvas is up.\n\n**Design: waiting on you**');
    // No message is no line to rule out: a ! row skips it as any Text match does.
    await run(null);

    expect(executed).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => row.status)).toEqual(['succeeded', 'skipped', 'skipped']);
    expect(rows[2]).toMatchObject({ detail: `Text match not met: ${TEXT_MATCH_NO_REPLY_REASON}` });
  });

  it('skips a Text match row when the caller has no final message to give it', async () => {
    const executed = vi.fn(async () => ({ detail: 'ok' }));
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ final_line: 'Verdict: Ready' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
    });
    expect(executed).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: 'skipped', detail: TEXT_MATCH_NO_TURN_REASON, finalLine: null });
  });

  it('checks Frequency first: a spent row is skipped for its limit and nothing is matched', async () => {
    const { rows, repository } = fakeRuns({ a1: 1 });
    await runAutomations({
      automations: [automation({ final_line: 'Verdict: Ready', max_runs: 1 })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
      agentReply: REPLY_READY,
    });
    expect(rows[0]).toMatchObject({ status: 'skipped', detail: 'Already ran once on this task, its limit.', finalLine: null });
  });

  it('a Text match row never joins the group Condition check, and a prose row still does', async () => {
    const checkConditions = vi.fn(async (rows: ColumnAutomation[]) => ({
      ok: true as const,
      answers: new Map(rows.map((row) => [row.id, { met: true, reason: null }])),
    }));
    const { repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ id: 'text', final_line: 'Verdict: Ready' }), automation({ id: 'prose', condition: 'Tests pass' })],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
      agentReply: REPLY_READY,
      checkConditions,
    });
    expect(checkConditions).toHaveBeenCalledTimes(1);
    expect(checkConditions.mock.calls[0][0].map((row) => row.id)).toEqual(['prose']);
  });

  it('has a Text match only on a turn end, and with a word in it', () => {
    expect(hasFinalLine({ final_line: 'Verdict: Ready', trigger: 'turn_end' })).toBe(true);
    expect(hasFinalLine({ final_line: 'Verdict: Ready', trigger: 'enter' })).toBe(false);
    expect(hasFinalLine({ final_line: '   ', trigger: 'turn_end' })).toBe(false);
    expect(hasFinalLine({ final_line: null, trigger: 'turn_end' })).toBe(false);
    expect(hasGuard({ condition: null, final_line: 'Verdict: Ready', trigger: 'turn_end', max_runs: null })).toBe(true);
    expect(hasGuard({ condition: null, final_line: null, trigger: 'turn_end', max_runs: null })).toBe(false);
  });
});

// Enter and exit groups run inside the move's task lock, so the one Condition
// check they make is bounded: the group's own budget, else
// CONDITION_CHECK_WAIT_MS, and the move's own abort. Without the bound a slow
// Automation agent, or a queue of turn-end checks ahead of it, held that
// task's lock for minutes.
// #1078: `reportsUserMessages` feeds canColumnRun with the row's source, so the engine
// refuses a user-source row exactly as the board shows it, with its own reason.
describe('Text match on the user\'s message: reportsUserMessages', () => {
  const USER_ROW = { final_line: '*signed off*', text_match_source: 'user' as const };
  const AGENT_NAMES_PHRASE = 'To sign off, type signed off to continue.';

  async function runRow(
    row: Partial<ColumnAutomation>,
    extra: Partial<Parameters<typeof runAutomations>[0]>,
  ) {
    const executed = vi.fn(async () => ({ detail: 'Moved.' }));
    const { rows, repository } = fakeRuns();
    await runAutomations({
      automations: [automation(row)],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: new AbortController().signal,
      registry: registryOf(adapter('webhook', executed)),
      agentReply: AGENT_NAMES_PHRASE,
      ...extra,
    });
    return { executed, rows };
  }

  it('skips a user-source row with the unreported-messages reason when the agent cannot report them', async () => {
    const { executed, rows } = await runRow(USER_ROW, {
      reportsUserMessages: false,
      userMessage: { readable: true, messages: ['Signed off.'] },
    });
    expect(executed).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'skipped', detail: englishText(USER_MESSAGES_UNREPORTED_REASON), finalLine: null });
  });

  it('still runs an agent-source row when the agent cannot report user messages', async () => {
    const { executed } = await runRow(
      { final_line: 'Verdict: Ready', text_match_source: 'agent' },
      { reportsUserMessages: false, agentReply: 'All done.\n\nVerdict: Ready' },
    );
    expect(executed).toHaveBeenCalledTimes(1);
  });

  it('skips with the unreadable reason when reportsUserMessages is unknown and no message was read', async () => {
    const { executed, rows } = await runRow(USER_ROW, {});
    expect(executed).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      status: 'skipped',
      detail: textMatchNotMetReason({ met: false, reason: USER_TEXT_MATCH_UNREADABLE_REASON }),
    });
  });

  it('runs a user-source row on a matching, readable user message', async () => {
    const { executed, rows } = await runRow(USER_ROW, {
      userMessage: { readable: true, messages: ['Signed off.'] },
    });
    expect(executed).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'succeeded', finalLine: { met: true } });
  });

  it('never runs a user-source row off the agent reply, even when the reply matches', async () => {
    const { executed } = await runRow(USER_ROW, { agentReply: 'Signed off.', reportsUserMessages: true });
    expect(executed).not.toHaveBeenCalled();
  });
});

describe('the bound on a group Condition check', () => {
  /** Run one group with a guarded row and return the limits its single check was given. */
  async function limitsGiven(
    trigger: 'enter' | 'exit',
    options: { groupBudgetMs?: number; signal?: AbortSignal } = {},
  ): Promise<ConditionCheckLimits> {
    const checkConditions = vi.fn(async (rows: ColumnAutomation[], _limits: ConditionCheckLimits): Promise<ConditionCheckResult> => ({
      ok: true,
      answers: new Map(rows.map((row) => [row.id, { met: true, reason: null }])),
    }));
    const { repository } = fakeRuns();
    await runAutomations({
      automations: [automation({ id: 'guarded', trigger, condition: 'Tests pass' })],
      column: COLUMN,
      context: context(trigger),
      runs: repository,
      signal: options.signal ?? new AbortController().signal,
      groupBudgetMs: options.groupBudgetMs,
      registry: registryOf(adapter('webhook', async () => ({ detail: 'ok' }))),
      checkConditions,
    });
    expect(checkConditions).toHaveBeenCalledTimes(1);
    return checkConditions.mock.calls[0][1];
  }

  it('gives an exit group no more than its group budget', async () => {
    const limits = await limitsGiven('exit');

    expect(limits.timeoutMs).toBeGreaterThan(0);
    expect(limits.timeoutMs).toBeLessThanOrEqual(EXIT_GROUP_BUDGET_MS);
    expect(limits.timeoutMs).toBeLessThanOrEqual(CONDITION_CHECK_WAIT_MS);
  });

  it('gives a group the time left of a tighter budget it was handed', async () => {
    const limits = await limitsGiven('exit', { groupBudgetMs: 10_000 });

    expect(limits.timeoutMs).toBeGreaterThan(9_000);
    expect(limits.timeoutMs).toBeLessThanOrEqual(10_000);
  });

  // EXIT_GROUP_BUDGET_MS and CONDITION_CHECK_WAIT_MS are both 60 s today, so a
  // budget that is looser than either is the case that tells the two caps apart.
  it.each(['enter', 'exit'] as const)('caps a %s group at CONDITION_CHECK_WAIT_MS however loose its budget', async (trigger) => {
    const limits = await limitsGiven(trigger, { groupBudgetMs: 120_000 });

    expect(limits.timeoutMs).toBe(CONDITION_CHECK_WAIT_MS);
  });

  it('gives an enter group with no budget of its own CONDITION_CHECK_WAIT_MS', async () => {
    const limits = await limitsGiven('enter');

    expect(limits.timeoutMs).toBe(CONDITION_CHECK_WAIT_MS);
  });

  it('hands the check the group\'s own signal, so a superseded move stops the wait', async () => {
    const groupController = new AbortController();

    const limits = await limitsGiven('enter', { signal: groupController.signal });

    expect(limits.signal).toBe(groupController.signal);
  });
});

describe('a row that ends its group', () => {
  it('stops the list after a Move to column row runs, even when its own move aborted the signal', async () => {
    const order: string[] = [];
    const controller = new AbortController();
    const { rows, repository } = fakeRuns();
    const summary = await runAutomations({
      automations: [
        automation({ id: 'notify-first', type: 'notify' }),
        automation({ id: 'move', type: 'move_to_column', config: { targetColumn: 'Executing' } }),
        automation({ id: 'after', type: 'webhook' }),
      ],
      column: COLUMN,
      context: context(),
      runs: repository,
      signal: controller.signal,
      registry: registryOf(
        adapter('notify', async () => { order.push('notify'); return { detail: 'Shown' }; }),
        adapter('move_to_column', async () => {
          order.push('move');
          // The move a row makes supersedes the group's other work; the runner
          // must still record this row as having run and stop cleanly.
          controller.abort();
          return { detail: 'Moved to Executing.' };
        }),
        adapter('webhook', async () => { order.push('webhook'); return { detail: 'HTTP 204' }; }),
      ),
    });
    expect(order).toEqual(['notify', 'move']);
    expect(summary.endedGroup).toBe(true);
    expect(rows.map((row) => [row.automationId, row.status])).toEqual([
      ['notify-first', 'succeeded'],
      ['move', 'succeeded'],
    ]);
  });
});
