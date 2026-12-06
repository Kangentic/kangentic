import { MOBILE_CAPABILITY_VERBS, type MobileAccessLevel, type MobileCapabilityVerb } from './types';

/**
 * The permissions a View only phone holds: it watches agents, boards and
 * changes, and gets a push when an agent needs it. Main grants a View only
 * phone exactly this set at every launch, so a view verb added here reaches
 * every View only phone on the next start.
 *
 * Every verb is in exactly one of the two groups
 * (`tests/unit/mobile-permission-levels.test.ts`), so a verb added to the
 * protocol fails CI until someone decides which group it joins.
 */
export const MOBILE_VIEW_VERBS: readonly MobileCapabilityVerb[] = [
  'read-stream',
  'read-board',
  'read-diff',
  'board-tool-read',
  'register-push',
];

/** Everything that acts: on an agent, on a task, or on this computer. In the order the Edit phone dialog lists them. */
export const MOBILE_CONTROL_VERBS: readonly MobileCapabilityVerb[] = [
  'send-user-message',
  'answer-permission-prompt',
  'interactive-terminal',
  'move-task',
  'start-session',
  'pause-session',
  'board-tool-write',
  'command-terminal',
  'upload-attachment',
];

/** The verbs a preset level grants. Custom has no fixed set, so it is not a parameter here. */
export function capabilitiesForLevel(level: Exclude<MobileAccessLevel, 'custom'>): MobileCapabilityVerb[] {
  return level === 'full' ? [...MOBILE_CAPABILITY_VERBS] : [...MOBILE_VIEW_VERBS];
}

/** Whether two verb collections hold the same verbs, ignoring order and repeats. */
export function sameVerbSet(left: Iterable<string>, right: Iterable<string>): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...rightSet].every((verb) => leftSet.has(verb));
}

/** The level a set of verbs reads as: a preset when it matches that preset exactly, Custom otherwise. */
export function levelForCapabilities(verbs: readonly string[]): MobileAccessLevel {
  if (sameVerbSet(verbs, MOBILE_CAPABILITY_VERBS)) return 'full';
  if (sameVerbSet(verbs, MOBILE_VIEW_VERBS)) return 'view';
  return 'custom';
}
