/**
 * Encodes/decodes a BridgeMessage to/from the plaintext bytes that flow
 * into and out of secretstream.seal()/open(). Nothing above this module
 * cares about the wire encoding.
 *
 * Two self-describing frame forms (protocol v2):
 * - Raw UTF-8 JSON. Every JSON message starts with '{' (0x7B), which
 *   doubles as the format discriminant.
 * - Deflated JSON: [0x01][u32le decodedByteLength][deflate-raw bytes].
 *   encodeMessage produces this automatically when the JSON exceeds
 *   COMPRESSION_THRESHOLD bytes and deflate actually helps; transcript
 *   deltas and windowed history pages are text-heavy and typically
 *   shrink 5-10x, which is what keeps chunked pushes small and fast.
 *
 * Size-bounded on both directions - even though this content is
 * post-Noise-authentication (unlike the QR payload), a malformed or
 * oversized message from a buggy or compromised peer should fail fast
 * with a clear error rather than trigger unbounded JSON parsing or a
 * decompression bomb: the declared decoded length is validated against
 * MAX_DECODED_LENGTH before any inflation happens, inflation is capped
 * to exactly that allocation, and the result must fill it.
 */
import { deflateSync, inflateSync } from 'fflate';
import { isCapabilityVerb } from '../capabilities/verbs';
import type { BridgeEvent } from '../events/event';
import type { BridgeMessage, CapabilityErrorCode, JsonValue } from './messages';
import { isJsonValue, isRecord } from './json-value';

export const MAX_FRAME_LENGTH = 1024 * 1024;
/** Upper bound on the JSON a compressed frame may declare/inflate to. */
export const MAX_DECODED_LENGTH = 4 * 1024 * 1024;
/** JSON below this size ships raw - deflate overhead is not worth it. */
export const COMPRESSION_THRESHOLD = 4 * 1024;

const FRAME_FORMAT_DEFLATE = 0x01;
const JSON_OPEN_BRACE = 0x7b;
const DEFLATE_HEADER_LENGTH = 5;

/** The `code` a desktop puts on its refusal of a verb its build does not know. */
export const UNSUPPORTED_VERB_ERROR_CODE: CapabilityErrorCode = 'unsupported-verb';

/** The `code` a desktop puts on its refusal of a response that would not fit the frame caps above. */
export const RESPONSE_TOO_LARGE_ERROR_CODE: CapabilityErrorCode = 'response-too-large';

/** The `code` on a refusal that named a project this desktop does not have. */
export const UNKNOWN_PROJECT_ERROR_CODE: CapabilityErrorCode = 'unknown-project';

/** The `code` on a refusal that named a session id that is not live. */
export const UNKNOWN_SESSION_ERROR_CODE: CapabilityErrorCode = 'unknown-session';

/** The `code` on a `command-terminal` start refused at the per-project cap. */
export const COMMAND_TERMINAL_LIMIT_ERROR_CODE: CapabilityErrorCode = 'command-terminal-limit';

/** The `code` on a `command-terminal` stop that named a session which is not a Command Terminal. */
export const NOT_COMMAND_TERMINAL_ERROR_CODE: CapabilityErrorCode = 'not-command-terminal';

/** The `code` on a start refused because the project's agent CLI is not installed. */
export const AGENT_UNAVAILABLE_ERROR_CODE: CapabilityErrorCode = 'agent-unavailable';

/** The `code` on a `command-terminal` start that failed for any other reason. */
export const COMMAND_TERMINAL_START_FAILED_ERROR_CODE: CapabilityErrorCode = 'command-terminal-start-failed';

/** The `code` on a `command-terminal` resume of a conversation that can no longer be resumed. */
export const CONVERSATION_GONE_ERROR_CODE: CapabilityErrorCode = 'conversation-gone';

/** The `code` on a `command-terminal` resume of a conversation a live terminal holds, or another resume is starting. */
export const CONVERSATION_OPEN_ERROR_CODE: CapabilityErrorCode = 'conversation-open';

/** The `code` on an upload whose declared size or piece is over the caps. */
export const ATTACHMENT_TOO_LARGE_ERROR_CODE: CapabilityErrorCode = 'attachment-too-large';

/** The `code` on a `piece` that did not start at the bytes the desktop holds. */
export const UPLOAD_OUT_OF_ORDER_ERROR_CODE: CapabilityErrorCode = 'upload-out-of-order';

/** The `code` on an upload id that is gone, expired, or another device's or project's. */
export const UNKNOWN_UPLOAD_ERROR_CODE: CapabilityErrorCode = 'unknown-upload';

/** The `code` on a finish or use of an upload that has not received every byte. */
export const UPLOAD_INCOMPLETE_ERROR_CODE: CapabilityErrorCode = 'upload-incomplete';

/** The `code` on a `begin` past what the desktop keeps for one device. */
export const UPLOAD_LIMIT_ERROR_CODE: CapabilityErrorCode = 'upload-limit';

/** The `code` on a `send-user-message` with `uploadIds` to a session with no live terminal. */
export const UPLOAD_NEEDS_LIVE_SESSION_ERROR_CODE: CapabilityErrorCode = 'upload-needs-live-session';

/** The `code` on a paste into an SSH host's session whose upload could not be copied there. */
export const UPLOAD_NOT_ON_HOST_ERROR_CODE: CapabilityErrorCode = 'upload-not-on-host';

/** The `code` on a refusal of a verb this device's grant does not include. */
export const NOT_GRANTED_ERROR_CODE: CapabilityErrorCode = 'not-granted';

/** The `code` on a `move-task` that would delete unsaved work and was not confirmed. */
export const UNSAVED_WORK_ERROR_CODE: CapabilityErrorCode = 'unsaved-work';

/** The `code` on a `send-user-message` to an agent that is still starting, when the desktop cannot hold the message for it. */
export const SESSION_STARTING_ERROR_CODE: CapabilityErrorCode = 'session-starting';

const UNSUPPORTED_VERB_ERROR_NAME = 'UnsupportedVerbError';

/**
 * Thrown by `decodeMessage` for a capability-request whose envelope is
 * well-formed (a string `requestId`, a string `verb`, a JSON `payload`) but
 * whose verb this build's `CAPABILITY_VERBS` does not carry. It is the one
 * decode failure that names its request, so the receiver can ANSWER it
 * (`{ ok: false, code: 'unsupported-verb' }`) instead of dropping the frame.
 *
 * Without this a desktop that predates a verb sent nothing back at all, and
 * the phone that sent it timed out, unable to tell an old desktop from an
 * unreachable one. Every verb added to the protocol has that failure mode on
 * a mixed-version pair. A frame that is NOT a well-formed request (a missing
 * `requestId`, a non-string `verb`, a non-JSON `payload`) still throws a
 * plain `Error` and stays a silent rejection: there is nothing to answer, and
 * answering unstructured input would hand a probe to whoever sent it.
 */
export class UnsupportedVerbError extends Error {
  readonly requestId: string;
  readonly verb: string;

  constructor(requestId: string, verb: string) {
    super(`capability-request has an unsupported "verb": ${verb}`);
    this.name = UNSUPPORTED_VERB_ERROR_NAME;
    this.requestId = requestId;
    this.verb = verb;
  }
}

/**
 * Keyed on `name`, not `instanceof`: the desktop consumes this package from
 * source through a workspace alias while the mobile app resolves the published
 * `dist`, and a bundler can hold two copies of the class, which `instanceof`
 * would tell apart.
 */
export function isUnsupportedVerbError(error: unknown): error is UnsupportedVerbError {
  if (!(error instanceof Error) || error.name !== UNSUPPORTED_VERB_ERROR_NAME) return false;
  const candidate = error as Partial<UnsupportedVerbError>;
  return typeof candidate.requestId === 'string' && typeof candidate.verb === 'string';
}

export function encodeMessage(message: BridgeMessage): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(message));
  if (json.length > MAX_DECODED_LENGTH) {
    throw new Error(`Encoded bridge message exceeds ${MAX_DECODED_LENGTH} bytes before compression`);
  }
  let frame = json;
  if (json.length > COMPRESSION_THRESHOLD) {
    const compressed = deflateSync(json);
    if (compressed.length + DEFLATE_HEADER_LENGTH < json.length) {
      frame = new Uint8Array(DEFLATE_HEADER_LENGTH + compressed.length);
      frame[0] = FRAME_FORMAT_DEFLATE;
      new DataView(frame.buffer).setUint32(1, json.length, true);
      frame.set(compressed, DEFLATE_HEADER_LENGTH);
    }
  }
  if (frame.length > MAX_FRAME_LENGTH) {
    throw new Error(`Encoded bridge message exceeds ${MAX_FRAME_LENGTH} bytes`);
  }
  return frame;
}

/**
 * Why `encodeMessage` would throw for `message`, or null when it would not,
 * without keeping the frame. A sender with side effects asks this BEFORE
 * committing them, so it can send something smaller instead of committing to
 * a message it cannot send (the desktop re-takes a shorter terminal seed).
 *
 * Exact, not an estimate. Raw UTF-8 JSON at or under MAX_FRAME_LENGTH always
 * fits, because `encodeMessage` only switches to deflate when deflate is
 * smaller, so that common case costs one stringify. A larger message runs the
 * real encode, deflate included, and a sender that then sends it pays that
 * encode a second time. Measured terminal seeds are far under the threshold.
 */
export function encodeMessageFailure(message: BridgeMessage): string | null {
  try {
    if (new TextEncoder().encode(JSON.stringify(message)).length <= MAX_FRAME_LENGTH) return null;
    encodeMessage(message);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function decodeMessage(bytes: Uint8Array): BridgeMessage {
  if (bytes.length > MAX_FRAME_LENGTH) {
    throw new Error(`Bridge message frame exceeds ${MAX_FRAME_LENGTH} bytes`);
  }
  if (bytes.length === 0) throw new Error('Bridge message frame is empty');

  let json: Uint8Array;
  if (bytes[0] === JSON_OPEN_BRACE) {
    json = bytes;
  } else if (bytes[0] === FRAME_FORMAT_DEFLATE) {
    if (bytes.length < DEFLATE_HEADER_LENGTH + 1) throw new Error('Compressed bridge message frame is truncated');
    const declaredLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1, true);
    if (declaredLength === 0 || declaredLength > MAX_DECODED_LENGTH) {
      throw new Error(`Compressed bridge message declares an invalid decoded length: ${declaredLength}`);
    }
    // fflate stops at the preallocated `out` size, so a frame lying about
    // its decoded length cannot balloon past the declared allocation.
    json = inflateSync(bytes.subarray(DEFLATE_HEADER_LENGTH), { out: new Uint8Array(declaredLength) });
    if (json.length !== declaredLength) {
      throw new Error('Compressed bridge message decoded length does not match its declaration');
    }
  } else {
    throw new Error(`Unknown bridge message frame format: 0x${bytes[0].toString(16)}`);
  }

  const parsed: unknown = JSON.parse(new TextDecoder().decode(json));
  return validateBridgeMessage(parsed);
}

/**
 * Per-kind event validation. Each kind has a different required key set
 * (transcript/activity/terminal are session-scoped, board is project-scoped
 * with an optional task, diff is task-scoped or, for a project-folder diff,
 * project-scoped) - there is no single field
 * (e.g. a universal "taskId") every event kind carries, so this cannot be a
 * single shared check.
 */
function validateEvent(event: Record<string, unknown>): BridgeEvent {
  if (typeof event.kind !== 'string') throw new Error('event message missing a valid "kind"');
  if (!isJsonValue(event.payload)) throw new Error('event payload is not JSON-serializable');

  switch (event.kind) {
    case 'transcript':
    case 'activity':
    case 'terminal':
    case 'terminal-resize': {
      if (typeof event.sessionId !== 'string') throw new Error(`"${event.kind}" event is missing "sessionId"`);
      if (typeof event.taskId !== 'string') throw new Error(`"${event.kind}" event is missing "taskId"`);
      return event as unknown as BridgeEvent;
    }
    case 'board': {
      if (typeof event.projectId !== 'string') throw new Error('"board" event is missing "projectId"');
      if (event.taskId !== undefined && typeof event.taskId !== 'string') throw new Error('"board" event has a non-string "taskId"');
      return event as unknown as BridgeEvent;
    }
    case 'diff': {
      if (event.taskId !== undefined && typeof event.taskId !== 'string') throw new Error('"diff" event has a non-string "taskId"');
      if (event.projectId !== undefined && typeof event.projectId !== 'string') throw new Error('"diff" event has a non-string "projectId"');
      if ((event.taskId === undefined) === (event.projectId === undefined)) {
        throw new Error('"diff" event must carry exactly one of "taskId" and "projectId"');
      }
      return event as unknown as BridgeEvent;
    }
    default:
      throw new Error(`event message has an unknown event kind: ${event.kind}`);
  }
}

function validateBridgeMessage(value: unknown): BridgeMessage {
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw new Error('Invalid bridge message: missing "type"');
  }

  switch (value.type) {
    case 'heartbeat':
      return { type: 'heartbeat' };

    case 'capability-request': {
      // The whole envelope is validated BEFORE verb membership, so an unknown
      // verb is only ever reported for a request the receiver could answer.
      if (typeof value.requestId !== 'string') throw new Error('capability-request missing "requestId"');
      if (typeof value.verb !== 'string') throw new Error('capability-request has an invalid "verb"');
      if (!isJsonValue(value.payload)) throw new Error('capability-request has a non-JSON "payload"');
      if (!isCapabilityVerb(value.verb)) throw new UnsupportedVerbError(value.requestId, value.verb);
      return { type: 'capability-request', requestId: value.requestId, verb: value.verb, payload: value.payload };
    }

    case 'capability-response': {
      if (typeof value.requestId !== 'string') throw new Error('capability-response missing "requestId"');
      if (typeof value.ok !== 'boolean') throw new Error('capability-response missing "ok"');
      if (value.payload !== undefined && !isJsonValue(value.payload)) throw new Error('capability-response has a non-JSON "payload"');
      if (value.error !== undefined && typeof value.error !== 'string') throw new Error('capability-response has a non-string "error"');
      // Shape-checked only, never against the CapabilityErrorCode union: a
      // code this build does not know must not fail the whole response on an
      // older peer, which still has `error` to show. The union is the
      // TypeScript contract for senders.
      if (value.code !== undefined && typeof value.code !== 'string') throw new Error('capability-response has a non-string "code"');
      return {
        type: 'capability-response',
        requestId: value.requestId,
        ok: value.ok,
        payload: value.payload as JsonValue | undefined,
        error: value.error as string | undefined,
        code: value.code as CapabilityErrorCode | undefined,
      };
    }

    case 'event': {
      if (!isRecord(value.event)) throw new Error('event message missing a valid "event"');
      return { type: 'event', event: validateEvent(value.event) };
    }

    default:
      throw new Error(`Unknown bridge message type: ${value.type}`);
  }
}
