import type { ColumnAutomation, Swimlane, Task } from '../../shared/types';
import { firstMessageGuardFor, firstMessageTemplateFor } from '../../shared/automations/first-message';
import { matchesTaskFilter } from '../../shared/automations/automation-filter';
import type { RunConditionAnswer } from '../db/repositories/automation-run-repository';
import type { ConditionCheckLimits } from './condition-check/condition-check';
import { CONDITION_CHECK_WAIT_MS, type ConditionCheckResult, type JoinedCondition } from './automation-runner';

/**
 * Whether a task's first agent in a column opens on the column's first message
 * (#1303). The built-in "Send first message" row may carry a Condition. A task
 * it misses gets no first message for this spawn, as if the row were Off, so
 * the column's first matching message row takes the prompt slot instead.
 *
 * The Task lines are checked in code from the task's priority and labels. An
 * Evaluation rides the enter group's one Condition call (`joinCondition`), and
 * is asked on its own only where no group call is made: a column with no enter
 * rows, a task whose automations are paused, every row filtered out, a handoff,
 * a Resume that starts over. No answer, a failed call, or a late one is a miss,
 * as an enter row with an unanswered Condition is skipped.
 *
 * Not a runner row: it records no automation run, and the task's automation
 * switch does not hold it, as the first message was never held by it.
 */
export interface FirstMessageGate {
  /** The first message for this spawn, or undefined when it sends none. Decided once. */
  resolve(): Promise<string | undefined>;
  /** The Evaluation for the enter group's call, or null when the row needs none. */
  joinCondition: JoinedCondition | null;
}

export interface FirstMessageGateInput {
  lane: Swimlane;
  task: Pick<Task, 'id' | 'priority' | 'labels'>;
  /** Not the task's first agent here: no first message, whatever its Condition. */
  skip: boolean;
  /** Ask the Evaluation alone, when no enter group call carried it. */
  checkAlone: (rows: ColumnAutomation[], limits: ConditionCheckLimits) => Promise<ConditionCheckResult>;
  signal?: AbortSignal;
}

/** The id the Evaluation is asked under. Never a row's, which are UUIDs. */
export function firstMessageConditionId(laneId: string): string {
  return `first-message:${laneId}`;
}

/** The Evaluation shaped as an enter row, so the Condition check reads it as one. */
function firstMessageConditionRow(lane: Pick<Swimlane, 'id'>, condition: string): ColumnAutomation {
  const now = new Date().toISOString();
  return {
    id: firstMessageConditionId(lane.id),
    swimlane_id: lane.id,
    name: 'Send first message',
    type: 'send_message',
    trigger: 'enter',
    position: -1,
    enabled: true,
    config: {},
    condition,
    final_line: null,
    text_match_source: 'agent',
    filter: null,
    max_runs: null,
    created_at: now,
    updated_at: now,
  };
}

export function createFirstMessageGate(input: FirstMessageGateInput): FirstMessageGate {
  const { lane, task } = input;
  const template = input.skip ? undefined : firstMessageTemplateFor(lane);
  const guard = template === undefined ? null : firstMessageGuardFor(lane);
  const linesMatch = guard === null || matchesTaskFilter(guard.filter, task);
  const evaluationRow = template !== undefined && linesMatch && guard?.condition
    ? firstMessageConditionRow(lane, guard.condition)
    : null;

  // The group call's answer once the runner handed it over; undefined until then.
  let joinedAnswer: RunConditionAnswer | null | undefined;
  const joinCondition: JoinedCondition | null = evaluationRow === null
    ? null
    : { row: evaluationRow, onAnswer: (answer) => { joinedAnswer = answer; } };

  const standsAside = (why: string): undefined => {
    console.log(`[spawnAgent] Task ${task.id.slice(0, 8)}: the column's first message stands aside (${why}).`);
    return undefined;
  };

  const askAlone = async (row: ColumnAutomation): Promise<RunConditionAnswer | null> => {
    const result = await input.checkAlone([row], { signal: input.signal, timeoutMs: CONDITION_CHECK_WAIT_MS });
    return result.ok ? result.answers.get(row.id) ?? null : null;
  };

  const decide = async (): Promise<string | undefined> => {
    if (template === undefined) return undefined;
    if (!linesMatch) return standsAside('its Task lines do not match');
    if (evaluationRow === null) return template;
    const answer = joinedAnswer !== undefined ? joinedAnswer : await askAlone(evaluationRow);
    if (answer === null) return standsAside('its Evaluation was not answered');
    if (!answer.met) return standsAside('its Evaluation answered no');
    return template;
  };

  let decision: Promise<string | undefined> | null = null;
  return {
    resolve: () => {
      decision ??= decide();
      return decision;
    },
    joinCondition,
  };
}
