/**
 * A column's first message: the built-in "Send first message" row every agent
 * column shows first under On task enter. It is what a task's FIRST agent in
 * the column opens on, and replaces the fixed task template that used to be
 * the only opening. Stored on the column (`swimlanes.first_message_enabled`,
 * `swimlanes.first_message`) and in kangentic.json as
 * `automations.firstMessage`. Its rules for when it is sent are the template's:
 * a task created or promoted into the column, or moved in from To Do.
 */
import { DEFAULT_SPAWN_PROMPT_TEMPLATE } from './task-template-vars';
import type { BoardFirstMessageConfig, Swimlane } from './types';

/** What an untouched column sends: the task, its workflow block, its attachments. */
export const DEFAULT_FIRST_MESSAGE = DEFAULT_SPAWN_PROMPT_TEMPLATE;

/** The two column fields the first message reads. */
export type FirstMessageFields = Pick<Swimlane, 'first_message_enabled' | 'first_message'>;

/**
 * A first message as stored: null for the default. A blank message, a value
 * that is not a string, and the default spelled out are all the default, so a
 * column holds a message only when it was reworded.
 */
export function normalizeFirstMessage(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  if (message.trim() === '' || message.trim() === DEFAULT_FIRST_MESSAGE) return null;
  return message;
}

/**
 * The opening template a task's first agent in this column gets, or undefined
 * when the column's first message is off. A lane read before the fields
 * existed counts as on with the default.
 */
export function firstMessageTemplateFor(lane: Partial<FirstMessageFields> | null | undefined): string | undefined {
  if (lane?.first_message_enabled === false) return undefined;
  return normalizeFirstMessage(lane?.first_message) ?? DEFAULT_FIRST_MESSAGE;
}

/** Whether the column's first message differs from the default (the row's Reset shows). */
export function isFirstMessageReworded(message: string | null | undefined): boolean {
  return normalizeFirstMessage(message) !== null;
}

/**
 * The column's first message as kangentic.json holds it: only what differs
 * from the default, or undefined for none. To Do and Done start no agent, so
 * they never carry one.
 */
export function serializeFirstMessage(lane: Pick<Swimlane, 'role'> & FirstMessageFields): BoardFirstMessageConfig | undefined {
  if (lane.role === 'todo' || lane.role === 'done') return undefined;
  const config: BoardFirstMessageConfig = {};
  if (lane.first_message_enabled === false) config.enabled = false;
  const message = normalizeFirstMessage(lane.first_message);
  if (message !== null) config.message = message;
  return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Read a column's `automations.firstMessage` from kangentic.json, by hand or
 * not. Only `enabled` and `message` are taken. Anything but `false` is on, and
 * a message that is not a non-blank string, or is the default spelled out, is
 * the default. An absent key is the default, since the export omits it there.
 */
export function readFirstMessageConfig(automations: unknown): FirstMessageFields {
  const container = typeof automations === 'object' && automations !== null && !Array.isArray(automations)
    ? (automations as Record<string, unknown>).firstMessage
    : undefined;
  const config = typeof container === 'object' && container !== null && !Array.isArray(container)
    ? (container as Record<string, unknown>)
    : {};
  return {
    first_message_enabled: config.enabled !== false,
    first_message: normalizeFirstMessage(config.message),
  };
}
