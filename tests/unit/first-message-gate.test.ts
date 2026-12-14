/**
 * The built-in "Send first message" row's Condition (#1303,
 * src/main/automations/first-message-gate.ts). A miss must send no first
 * message for that spawn, so the column's own message takes the prompt slot;
 * a wrong answer here opens every agent in the column on the wrong message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFirstMessageGate, firstMessageConditionId, type FirstMessageGateInput } from '../../src/main/automations/first-message-gate';
import { CONDITION_CHECK_WAIT_MS, type ConditionCheckResult } from '../../src/main/automations/automation-runner';
import { DEFAULT_FIRST_MESSAGE } from '../../src/shared/automations/first-message';
import type { AutomationTaskFilter, Swimlane } from '../../src/shared/types';

const NOT_BUG: AutomationTaskFilter = { priorities: { with: [], without: [] }, labels: { with: [], without: ['bug'] } };
const LANE_ID = 'lane-exec';

function makeLane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: LANE_ID,
    name: 'Executing',
    role: null,
    first_message_enabled: true,
    first_message: '/plan {{title}}',
    first_message_filter: null,
    first_message_condition: null,
    ...overrides,
  } as Swimlane;
}

function answered(met: boolean): ConditionCheckResult {
  return { ok: true, answers: new Map([[firstMessageConditionId(LANE_ID), { met, reason: met ? 'yes' : 'no' }]]) };
}

function gateFor(lane: Swimlane, overrides: Partial<FirstMessageGateInput> = {}) {
  const checkAlone = vi.fn<FirstMessageGateInput['checkAlone']>(async () => answered(true));
  const gate = createFirstMessageGate({ lane, task: { id: 'task-0001-aaaa', priority: 0, labels: ['docs'] }, skip: false, checkAlone, ...overrides });
  return { gate, checkAlone: overrides.checkAlone ? vi.mocked(overrides.checkAlone) : checkAlone };
}

describe('createFirstMessageGate', () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { log = vi.spyOn(console, 'log').mockImplementation(() => undefined); });
  afterEach(() => { log.mockRestore(); });

  it('sends the message to every task when the row has no Condition, and asks nothing', async () => {
    const { gate, checkAlone } = gateFor(makeLane());
    expect(gate.joinCondition).toBeNull();
    expect(await gate.resolve()).toBe('/plan {{title}}');
    expect(checkAlone).not.toHaveBeenCalled();
  });

  it('sends the default when the message was never reworded', async () => {
    const { gate } = gateFor(makeLane({ first_message: null }));
    expect(await gate.resolve()).toBe(DEFAULT_FIRST_MESSAGE);
  });

  it('sends nothing for a start that is not the first agent, or a row turned off', async () => {
    expect(await gateFor(makeLane(), { skip: true }).gate.resolve()).toBeUndefined();
    expect(await gateFor(makeLane({ first_message_enabled: false })).gate.resolve()).toBeUndefined();
  });

  it('stands aside for a task its Task lines miss, without asking the Evaluation', async () => {
    const lane = makeLane({ first_message_filter: NOT_BUG, first_message_condition: 'The task is small' });
    const { gate, checkAlone } = gateFor(lane, { task: { id: 'task-0002-bbbb', priority: 0, labels: ['bug'] } });
    expect(gate.joinCondition).toBeNull();
    expect(await gate.resolve()).toBeUndefined();
    expect(checkAlone).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('its Task lines do not match'));
  });

  it('sends to a task its Task lines match', async () => {
    const { gate } = gateFor(makeLane({ first_message_filter: NOT_BUG }));
    expect(await gate.resolve()).toBe('/plan {{title}}');
  });

  it('takes the Evaluation answer the enter group call handed over, and asks no second time', async () => {
    const { gate, checkAlone } = gateFor(makeLane({ first_message_condition: 'The task is small' }));
    expect(gate.joinCondition?.row).toMatchObject({ id: 'first-message:lane-exec', trigger: 'enter', condition: 'The task is small' });

    gate.joinCondition!.onAnswer({ met: false, reason: 'It is large' });
    expect(await gate.resolve()).toBeUndefined();
    expect(checkAlone).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('its Evaluation answered no'));
  });

  it('treats a group call that gave no answer as a miss', async () => {
    const { gate, checkAlone } = gateFor(makeLane({ first_message_condition: 'The task is small' }));
    gate.joinCondition!.onAnswer(null);
    expect(await gate.resolve()).toBeUndefined();
    expect(checkAlone).not.toHaveBeenCalled();
  });

  it('asks alone, on the group wait, when no group call carried the Evaluation', async () => {
    const controller = new AbortController();
    const { gate, checkAlone } = gateFor(makeLane({ first_message_condition: 'The task is small' }), { signal: controller.signal });
    expect(await gate.resolve()).toBe('/plan {{title}}');
    expect(checkAlone).toHaveBeenCalledTimes(1);
    const [rows, limits] = checkAlone.mock.calls[0];
    expect(rows.map((row) => row.id)).toEqual(['first-message:lane-exec']);
    expect(limits).toEqual({ signal: controller.signal, timeoutMs: CONDITION_CHECK_WAIT_MS });
  });

  it('stands aside when the standalone call answers no, fails, or leaves the row unanswered', async () => {
    const lane = makeLane({ first_message_condition: 'The task is small' });
    const results: ConditionCheckResult[] = [answered(false), { ok: false, reason: 'timed out' }, { ok: true, answers: new Map() }];
    for (const result of results) {
      const { gate } = gateFor(lane, { checkAlone: vi.fn(async () => result) });
      expect(await gate.resolve(), JSON.stringify(result)).toBeUndefined();
    }
  });

  it('decides once, however many times it is asked', async () => {
    const { gate, checkAlone } = gateFor(makeLane({ first_message_condition: 'The task is small' }));
    const [first, second] = await Promise.all([gate.resolve(), gate.resolve()]);
    expect(first).toBe(second);
    expect(checkAlone).toHaveBeenCalledTimes(1);
  });
});
