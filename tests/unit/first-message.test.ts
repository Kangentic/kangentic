/**
 * A column's first message (src/shared/automations/first-message.ts): the pure rules that
 * decide what a task's first agent opens on, and what kangentic.json holds.
 * A wrong rule here sends the wrong opening to every agent in a column, or
 * writes a default message into a team file.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FIRST_MESSAGE,
  firstMessageTemplateFor,
  isFirstMessageReworded,
  normalizeFirstMessage,
  readFirstMessageConfig,
  serializeFirstMessage,
  firstMessageGuardFor,
  type FirstMessageFields,
} from '../../src/shared/automations/first-message';
import { DEFAULT_PRIORITY_CONFIG, type Swimlane } from '../../src/shared/types';
import type { FirstMessageConditionProblem } from '../../src/shared/automations/first-message';

const LEVELS = DEFAULT_PRIORITY_CONFIG;

const REWORDED = '/opsx-apply {{title}}';

describe('normalizeFirstMessage', () => {
  it.each<[string, unknown, string | null]>([
    ['undefined', undefined, null],
    ['null', null, null],
    ['a number', 42, null],
    ['an object', { message: 'x' }, null],
    ['an empty string', '', null],
    ['whitespace only', '  \n\t ', null],
    ['the default', DEFAULT_FIRST_MESSAGE, null],
    ['the default with whitespace around it', `  ${DEFAULT_FIRST_MESSAGE}\n`, null],
    ['a reworded message', REWORDED, REWORDED],
    ['a reworded message keeps its own whitespace', `  ${REWORDED}\n`, `  ${REWORDED}\n`],
  ])('%s', (_label, input, expected) => {
    expect(normalizeFirstMessage(input)).toBe(expected);
  });
});

describe('firstMessageTemplateFor', () => {
  it.each<[string, Parameters<typeof firstMessageTemplateFor>[0], string | undefined]>([
    ['an undefined lane', undefined, DEFAULT_FIRST_MESSAGE],
    ['a null lane', null, DEFAULT_FIRST_MESSAGE],
    ['a lane read before the fields existed', {}, DEFAULT_FIRST_MESSAGE],
    ['a lane with the message off', { first_message_enabled: false, first_message: REWORDED }, undefined],
    ['a lane with a blank message', { first_message_enabled: true, first_message: '   ' }, DEFAULT_FIRST_MESSAGE],
    ['a lane with a null message', { first_message_enabled: true, first_message: null }, DEFAULT_FIRST_MESSAGE],
    ['a lane with a reworded message', { first_message_enabled: true, first_message: REWORDED }, REWORDED],
  ])('%s', (_label, lane, expected) => {
    expect(firstMessageTemplateFor(lane)).toBe(expected);
  });
});

describe('isFirstMessageReworded', () => {
  it.each<[string, string | null | undefined, boolean]>([
    ['null', null, false],
    ['undefined', undefined, false],
    ['blank', '  ', false],
    ['the default', DEFAULT_FIRST_MESSAGE, false],
    ['a reworded message', REWORDED, true],
  ])('%s', (_label, message, expected) => {
    expect(isFirstMessageReworded(message)).toBe(expected);
  });
});

describe('serializeFirstMessage', () => {
  it.each<[string, Pick<Swimlane, 'role' | 'first_message_enabled' | 'first_message'>, unknown]>([
    ['a todo column, even reworded and off', { role: 'todo', first_message_enabled: false, first_message: REWORDED }, undefined],
    ['a done column, even reworded and off', { role: 'done', first_message_enabled: false, first_message: REWORDED }, undefined],
    ['a column at the default', { role: null, first_message_enabled: true, first_message: null }, undefined],
    ['a column with the default spelled out', { role: null, first_message_enabled: true, first_message: DEFAULT_FIRST_MESSAGE }, undefined],
    ['a column with the message off', { role: null, first_message_enabled: false, first_message: null }, { enabled: false }],
    ['a column with a reworded message', { role: null, first_message_enabled: true, first_message: REWORDED }, { message: REWORDED }],
    ['a column off and reworded', { role: null, first_message_enabled: false, first_message: REWORDED }, { enabled: false, message: REWORDED }],
  ])('%s', (_label, lane, expected) => {
    expect(serializeFirstMessage({ first_message_filter: null, first_message_condition: null, ...lane }, LEVELS)).toEqual(expected);
  });
});

describe('readFirstMessageConfig', () => {
  const DEFAULTS = { first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null };

  it.each<[string, unknown, Partial<FirstMessageFields>]>([
    ['undefined automations', undefined, DEFAULTS],
    ['null automations', null, DEFAULTS],
    ['a string for automations', 'firstMessage', DEFAULTS],
    ['an array for automations', [{ firstMessage: { enabled: false } }], DEFAULTS],
    ['automations with no firstMessage', { onEnter: [] }, DEFAULTS],
    ['an array firstMessage', { firstMessage: [{ enabled: false, message: REWORDED }] }, DEFAULTS],
    ['a null firstMessage', { firstMessage: null }, DEFAULTS],
    ['enabled as the string no', { firstMessage: { enabled: 'no' } }, DEFAULTS],
    ['enabled false', { firstMessage: { enabled: false } }, { ...DEFAULTS, first_message_enabled: false }],
    ['a reworded message', { firstMessage: { message: REWORDED } }, { ...DEFAULTS, first_message: REWORDED }],
    ['a non-string message', { firstMessage: { message: 42 } }, DEFAULTS],
    ['a blank message', { firstMessage: { message: '  ' } }, DEFAULTS],
    ['the default spelled out', { firstMessage: { message: DEFAULT_FIRST_MESSAGE } }, DEFAULTS],
    ['off with a reworded message', { firstMessage: { enabled: false, message: REWORDED } }, { ...DEFAULTS, first_message_enabled: false, first_message: REWORDED }],
  ])('%s', (_label, automations, expected) => {
    expect(readFirstMessageConfig(automations, LEVELS)).toEqual({ fields: { ...DEFAULTS, ...expected }, conditionProblem: null });
  });
});

describe('the built-in row Condition (#1303)', () => {
  it('writes the Task lines by level name and the Evaluation, and reads them back', () => {
    const lane = {
      role: null,
      first_message_enabled: true,
      first_message: null,
      first_message_filter: { priorities: { with: [4], without: [] }, labels: { with: [], without: ['bug'] } },
      first_message_condition: '  The task is a bug fix  ',
    };
    const written = serializeFirstMessage(lane, LEVELS);
    expect(written).toEqual({ filter: { priorities: ['Urgent'], labels: { without: ['bug'] } }, condition: 'The task is a bug fix' });
    expect(readFirstMessageConfig({ firstMessage: written }, LEVELS)).toEqual({
      fields: { first_message_enabled: true, first_message: null, first_message_filter: lane.first_message_filter, first_message_condition: 'The task is a bug fix' },
      conditionProblem: null,
    });
  });

  it.each<[string, unknown, FirstMessageConditionProblem]>([
    ['a malformed filter', { filter: { labels: 'bug' } }, { kind: 'filter-shape' }],
    ['a level no level has', { filter: { priorities: ['Critical'] } }, { kind: 'unknown-priorities', priorities: ['Critical'] }],
    ['a condition that is not text', { condition: 42 }, { kind: 'condition-not-text' }],
  ])('reports %s rather than dropping the Condition', (_label, firstMessage, problem) => {
    expect(readFirstMessageConfig({ firstMessage }, LEVELS).conditionProblem).toEqual(problem);
  });

  it('has no guard without a Condition', () => {
    expect(firstMessageGuardFor({ first_message_filter: null, first_message_condition: '   ' })).toBeNull();
    expect(firstMessageGuardFor({ first_message_condition: 'Is it a bug?' })).toEqual({ filter: null, condition: 'Is it a bug?' });
  });
});
