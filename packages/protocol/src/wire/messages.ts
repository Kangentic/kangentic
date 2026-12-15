/**
 * The application-level message shapes carried inside secretstream frames
 * once a bridge session is established (crypto/secretstream.ts handles
 * the encrypted framing; this is what gets encoded/decoded as the
 * plaintext payload - see framing.ts).
 *
 * Phase 1 wires the transport and the message ENVELOPE, not real
 * capability-verb handlers or event feeds - those are Phase 2 (data
 * feeds, interactive control) and Phase 3 (notifications). `payload` on
 * the request/response/event variants is intentionally a generic JSON
 * value here rather than a fully-typed union per verb/event, since the
 * real shapes depend on desktop internals (SessionManager, repositories,
 * DiffService) that Phase 2 integrates with; over-specifying them now
 * would just be guessing. The capability verb ENUM itself
 * (capabilities/verbs.ts) and the event type skeleton (events/) are
 * final for Phase 1; only their payload contents are deferred.
 */
import type { CapabilityVerb } from '../capabilities/verbs';
import type { BridgeEvent } from '../events/event';

/** JSON-serializable value - deliberately not `any`; every message payload must round-trip through JSON.stringify/parse. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface HeartbeatMessage {
  type: 'heartbeat';
}

export interface CapabilityRequestMessage {
  type: 'capability-request';
  requestId: string;
  verb: CapabilityVerb;
  payload: JsonValue;
}

/**
 * A stable key a client can branch on, beside the human-readable `error`.
 * A union rather than a bare string so a new code is a deliberate addition
 * here, not a typo at a call site.
 *
 * - `unsupported-verb`: the desktop's build does not know the verb (see
 *   `UnsupportedVerbError` in framing.ts), so a newer phone can tell "desktop
 *   is old" from "desktop is unreachable" and show the right copy.
 * - `response-too-large`: the answer would not fit the frame caps
 *   (MAX_DECODED_LENGTH before compression, MAX_FRAME_LENGTH after), so the
 *   desktop refused instead of sending it. The request was valid and its
 *   target still exists, so a client must not read it as the target being
 *   gone (a session ending, a project removed). It is a backstop. A desktop
 *   shrinks a `read-stream` terminal seed to fit rather than refuse it, so a
 *   phone's terminal subscribe is never answered with this code.
 * - `unknown-project`: the request named a project id this desktop does not
 *   have (removed, or never registered).
 * - `unknown-session`: the request named a session id that is not live. For a
 *   `command-terminal` stop it means the terminal already ended, so a phone
 *   treats it as stopped.
 * - `command-terminal-limit`: the project already runs the most Command
 *   Terminals a project may have at once (four).
 * - `not-command-terminal`: a `command-terminal` stop named a session that is
 *   not a Command Terminal (a task's agent). Nothing was stopped.
 * - `agent-unavailable`: the project's agent CLI could not be found on the
 *   desktop, so nothing could be started.
 * - `command-terminal-start-failed`: a `command-terminal` start failed for any
 *   other reason. `error` carries the desktop's text for logs.
 * - `conversation-gone`: a `command-terminal` resume named a conversation that
 *   can no longer be resumed (its record or transcript is gone). Drop its row.
 * - `conversation-open`: a `command-terminal` resume named a conversation a
 *   live terminal already holds, or that another resume is starting. Nothing
 *   was started.
 * - `attachment-too-large`: an `upload-attachment` `begin` declared more than
 *   `UPLOAD_ATTACHMENT_MAX_BYTES`, or a `piece` was larger than
 *   `UPLOAD_PIECE_MAX_BYTES` or ran past the declared size.
 * - `upload-out-of-order`: a `piece` did not start at the bytes the desktop
 *   holds. Ask `status` and send from its `receivedBytes`.
 * - `unknown-upload`: the upload id is gone, expired, or not this device's or
 *   this project's. They all read the same, so an id says nothing about
 *   another device. Begin again.
 * - `upload-incomplete`: a `finish`, or a use of an upload, came before every
 *   declared byte arrived.
 * - `upload-limit`: this device already holds as many uploads, or as many
 *   bytes, as the desktop keeps for one device. Use or discard one first.
 * - `upload-needs-live-session`: `send-user-message` carried `uploadIds` to a
 *   session with no live terminal, where the message would be held. Nothing
 *   was sent or held.
 * - `upload-not-on-host`: the session's agent runs on an SSH host and the
 *   upload could not be copied there. Nothing was pasted.
 * - `not-granted`: this device's grant does not include the verb. The user
 *   narrowed it on the desktop, possibly a moment ago, so the phone's copy of
 *   `ReadBoardSnapshotResponsePayload.grantedCapabilities` may be stale. Treat
 *   it as an answer, not a failure: drop the verb from that copy and show
 *   nothing. Nothing was done.
 * - `unsaved-work`: a `move-task` would delete work that exists nowhere else,
 *   or the desktop could not check. Nothing was moved. The response's `payload`
 *   is an `UnsavedWorkRefusalPayload` with the counts. Ask the person, then
 *   send the same move with `confirmUnsavedWork: true`.
 * - `session-starting`: the session's agent is still starting and the desktop
 *   could not hold the request for it: a `send-user-message` with `uploadIds`
 *   or to a session with no task, or an `upload-attachment` `paste`. Nothing
 *   was sent, and an upload is kept. Try again in a moment.
 *
 * A peer must treat a code it does not know as a generic failure and show
 * `error` or a plain line of its own: a newer desktop may add codes.
 */
export type CapabilityErrorCode =
  | 'unsupported-verb'
  | 'response-too-large'
  | 'unknown-project'
  | 'unknown-session'
  | 'command-terminal-limit'
  | 'not-command-terminal'
  | 'agent-unavailable'
  | 'command-terminal-start-failed'
  | 'conversation-gone'
  | 'conversation-open'
  | 'attachment-too-large'
  | 'upload-out-of-order'
  | 'unknown-upload'
  | 'upload-incomplete'
  | 'upload-limit'
  | 'upload-needs-live-session'
  | 'upload-not-on-host'
  | 'not-granted'
  | 'unsaved-work'
  | 'session-starting';

export interface CapabilityResponseMessage {
  type: 'capability-response';
  requestId: string;
  ok: boolean;
  /** The verb's answer. On a refusal, present only for a `code` that says it carries one (`unsaved-work`). */
  payload?: JsonValue;
  /** Present only when ok is false. */
  error?: string;
  /**
   * Present only when ok is false AND the refusal has a stable key. Additive
   * on the wire: a peer whose decoder predates the field rebuilds the message
   * from the keys it knows and keeps `error`, so the text still shows.
   */
  code?: CapabilityErrorCode;
}

export interface EventMessage {
  type: 'event';
  event: BridgeEvent;
}

export type BridgeMessage = HeartbeatMessage | CapabilityRequestMessage | CapabilityResponseMessage | EventMessage;
