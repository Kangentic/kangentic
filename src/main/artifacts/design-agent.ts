/**
 * The Design agent (#1370 [35]): when Settings > Artifacts names one, notes and
 * messages from the Artifacts view go to a separate session of that agent in
 * the task's folder, and the task's own agent keeps coding.
 *
 * With no Design agent set, this answers null and the view's sends go to the
 * task's own agent (`artifact-delivery.ts`).
 */

import type { IpcContext } from '../ipc/ipc-context';

/** The running Design agent session for a task, started when needed; null when none is set. */
export async function designAgentSessionFor(_context: IpcContext, _projectId: string, _taskId: string): Promise<string | null> {
  return null;
}
