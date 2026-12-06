import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { MobileAccessLevel, MobileCapabilityVerb } from '../../../../shared/types';

/**
 * What each phone permission is called in Settings > Mobile Devices, and the
 * one line under it in the Edit phone dialog. The verbs themselves are
 * protocol tokens and never reach the UI. Descriptors, resolved with
 * translateText where they render.
 */
export interface MobilePermissionLabel {
  name: MessageDescriptor;
  description: MessageDescriptor;
}

export const MOBILE_PERMISSION_LABELS: Record<MobileCapabilityVerb, MobilePermissionLabel> = {
  'read-stream': { name: msg`Agent output`, description: msg`Watch a task's conversation and terminal live` },
  'read-board': { name: msg`Boards`, description: msg`See columns, tasks and the backlog` },
  'read-diff': { name: msg`Changes`, description: msg`Read a task's diff` },
  'board-tool-read': { name: msg`Task details`, description: msg`Search and read tasks, workflows and stats` },
  'register-push': { name: msg`Notifications`, description: msg`Get a push when an agent needs you` },
  'send-user-message': { name: msg`Messages`, description: msg`Send an agent a message` },
  'answer-permission-prompt': { name: msg`Permission prompts`, description: msg`Allow or deny what an agent asks to run` },
  'interactive-terminal': { name: msg`Terminal input`, description: msg`Type keys into an agent's terminal` },
  'move-task': { name: msg`Moving tasks`, description: msg`Move a task to another column` },
  'start-session': { name: msg`Starting agents`, description: msg`Start or resume a task's agent` },
  'pause-session': { name: msg`Pausing agents`, description: msg`Pause a task's agent, keeping its conversation` },
  'board-tool-write': { name: msg`Task edits`, description: msg`Create, edit and delete tasks; pause workflows` },
  'command-terminal': { name: msg`Command Terminals`, description: msg`Start and stop a project's Command Terminal` },
  'upload-attachment': { name: msg`File uploads`, description: msg`Attach a photo or file to a task or agent` },
};

export const MOBILE_PERMISSION_GROUP_LABELS = {
  view: { name: msg({ message: 'View', context: 'phone permission group' }), scope: msg`Watch agents, boards and changes` },
  control: { name: msg({ message: 'Control', context: 'phone permission group' }), scope: msg`Act on agents, tasks and this computer` },
} satisfies Record<'view' | 'control', { name: MessageDescriptor; scope: MessageDescriptor }>;

/** The three levels in the order the segmented control shows them, with each option's tip. */
export const MOBILE_ACCESS_LEVEL_OPTIONS: readonly { level: MobileAccessLevel; label: MessageDescriptor; tip: MessageDescriptor }[] = [
  { level: 'view', label: msg`View only`, tip: msg`Watch agents and get notifications, nothing more` },
  { level: 'full', label: msg`Full control`, tip: msg`Everything, including what later updates add` },
  { level: 'custom', label: msg({ message: 'Custom', context: 'phone permissions' }), tip: msg`Choose each permission` },
];
