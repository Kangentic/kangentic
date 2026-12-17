import { msg } from '@lingui/core/runtime-macro';
import type { MessageDescriptor } from '@lingui/core';
import type { TaskReportAgentKind } from '../../../../../shared/types';

/**
 * What each kind of agent is called in the Usage tab's Agents card and the
 * header strip's cost tip (#1453). Resolved with `translateText` where it renders.
 */
export const AGENT_KIND_LABELS: Record<TaskReportAgentKind, MessageDescriptor> = {
  main: msg({ message: 'Main', context: 'agent kind' }),
  isolated: msg({ message: 'Isolated', context: 'agent kind' }),
  design: msg({ message: 'Design', context: 'agent kind' }),
};
