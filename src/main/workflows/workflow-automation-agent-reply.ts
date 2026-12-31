import { automationAgentGap } from '../automations/automation-agent';
import { automationAgentDeps } from '../ipc/helpers/automation-agent-deps';
import type { IpcContext } from '../ipc/ipc-context';

/** What the save and start replies say when a step's check has no agent to run on. */
const NO_AUTOMATION_AGENT_SENTENCE =
  'No Automation agent is ready to judge steps, so cards may wait for the user to drag them on. '
  + 'Set one up in Settings > Workflows > Automation agent.';

/**
 * The sentence for a workflow whose steps nothing can judge, or '' when an
 * Automation agent is ready. It runs the setup checks the step's own check
 * starts with (`automationAgentGap`), so the reply and the step never disagree.
 * Only `'unavailable'` counts, since it leaves a card for a person. A
 * `'failed'` setup is tried again.
 *
 * Asked for each project in `projectIds`, since CLI paths are per project. The
 * caller leaves out a task already in Done, which has no step left to judge.
 */
export async function describeAutomationAgentForReply(
  context: Pick<IpcContext, 'configManager' | 'projectRepo'>,
  projectIds: readonly string[],
): Promise<string> {
  for (const projectId of new Set(projectIds)) {
    const projectPath = context.projectRepo.getById(projectId)?.path ?? null;
    const gap = await automationAgentGap(automationAgentDeps(context, projectPath), 'check');
    if (gap?.cause === 'unavailable') return NO_AUTOMATION_AGENT_SENTENCE;
  }
  return '';
}
