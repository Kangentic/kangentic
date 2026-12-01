/**
 * The complete set of capability verbs a paired device may be granted.
 * There is deliberately NO shell, file-read, or arbitrary-command verb --
 * absent from the protocol entirely, not filtered at runtime (the SSH
 * forced-command lesson: Chrome Remote Desktop and VS Code tunnels are the
 * counter-examples, identity-gated but capability-unscoped). Adding a new
 * verb here is a protocol change; it does not, by itself, grant anything --
 * the desktop's capability router (Phase 2) still has to implement and
 * wire a handler, and a device's roster entry still has to include it in
 * its CapabilitySet.
 *
 * Append only. The desktop mirrors this tuple by hand in its import-free
 * types module and pins the two equal INDEX for index, so a verb inserted
 * mid-list fails that parity test even when both lists hold the same names.
 *
 * `start-session` is the second lifecycle verb beside `move-task`: it spawns
 * or resumes a task's session in the column the task is already in, so a
 * phone's "Session ended" state can bring the agent back without moving the
 * task. A live session is an idempotent no-op; `start-session` never stops
 * anything.
 *
 * `pause-session` is the third lifecycle verb: it suspends a task's live
 * session exactly as the desktop's Pause button does, without moving the task,
 * and keeps the conversation for a later `start-session` Resume. Gate it on
 * `BoardTaskWire.pausable`.
 *
 * `command-terminal` starts or stops a Command Terminal: an AGENT CLI the
 * desktop launches at a project's root, the same session the desktop's
 * Ctrl+Shift+P terminal runs. It is not a shell verb. The phone names no
 * command, branch, model or effort, and the desktop ends the session when its
 * agent exits, so no bare shell is left behind for `interactive-terminal` to
 * reach. Stop accepts only a Command Terminal's session. Gate the phone's
 * Terminals button on `ReadBoardSnapshotResponsePayload.commandTerminalsOffered`.
 * Its `list-earlier` and `resume` actions read and resume the conversations of
 * terminals that ended; gate them on `earlierConversationsOffered`.
 *
 * `upload-attachment` is not a file verb in the sense above. It carries bytes
 * IN, in pieces, into a folder the desktop chooses, capped at
 * `UPLOAD_ATTACHMENT_MAX_BYTES`. The phone never names a path and nothing is
 * read back. A finished upload is pasted into a live session the way a desktop
 * drop is (`paste`, or `send-user-message`'s `uploadIds`), or stored on a task
 * (`board-tool-write`'s `uploadIds`). Each upload is bound to the device that
 * began it and the project it names. Gate the phone's paperclip on
 * `ReadBoardSnapshotResponsePayload.attachmentsOffered`.
 */
export const CAPABILITY_VERBS = [
  'read-stream',
  'read-board',
  'read-diff',
  'send-user-message',
  'move-task',
  'answer-permission-prompt',
  'interactive-terminal',
  'board-tool-read',
  'board-tool-write',
  'register-push',
  'start-session',
  'pause-session',
  'command-terminal',
  'upload-attachment',
] as const;

export type CapabilityVerb = (typeof CAPABILITY_VERBS)[number];

export function isCapabilityVerb(value: string): value is CapabilityVerb {
  return (CAPABILITY_VERBS as readonly string[]).includes(value);
}

/** Deny-by-default: a verb absent from the set is not authorized. */
export type CapabilitySet = ReadonlySet<CapabilityVerb>;

export function capabilitySetFromArray(verbs: readonly string[]): CapabilitySet {
  const set = new Set<CapabilityVerb>();
  for (const verb of verbs) {
    if (isCapabilityVerb(verb)) set.add(verb);
  }
  return set;
}

export function capabilitySetToArray(capabilities: CapabilitySet): CapabilityVerb[] {
  return Array.from(capabilities);
}
