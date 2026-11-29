import type { SessionRecord } from '../../shared/types';

/**
 * The prompt a queued resume still owes: its own `prompt`, the opening its
 * command was built with, while the task is still in the column it was written
 * for (`SessionRecord.prompt_owed_swimlane_id`). Null for any other record, and
 * for a task that moved on, since the message was for the column it left.
 *
 * Not `owedPromptOf`: that reads the lineage's oldest record, the fresh launch
 * that never ran. This record ran nothing either, but its conversation exists
 * and is resumed; only its own message is missing.
 *
 * Its own module, with no imports to mock: startup recovery and the Resume
 * button both read it.
 */
export function owedQueuedPromptOf(
  record: Pick<SessionRecord, 'prompt' | 'prompt_owed_swimlane_id'> | null | undefined,
  task: { swimlane_id: string },
): string | null {
  if (!record?.prompt_owed_swimlane_id || record.prompt_owed_swimlane_id !== task.swimlane_id) return null;
  return record.prompt?.trim() ? record.prompt : null;
}
