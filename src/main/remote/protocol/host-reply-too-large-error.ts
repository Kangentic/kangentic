/**
 * A host's answer to a request was too large to carry back, even in parts (Sentry DESKTOP-6X). The helper
 * throws it, its reply carries it to the link, and the link also makes one from an older helper's codec
 * `RangeError`, so main never sees the codec's own error. It crosses the pty host's transport as a name and a
 * code (`toPtyHostError`), so main reads it by those, never by `instanceof`.
 *
 * Its own module with no imports, so the helper's bundle and the link can both carry it.
 */

export const HOST_REPLY_TOO_LARGE_ERROR_NAME = 'HostReplyTooLargeError';
export const HOST_REPLY_TOO_LARGE_CODE = 'HOST_REPLY_TOO_LARGE';

export class HostReplyTooLargeError extends Error {
  readonly code = HOST_REPLY_TOO_LARGE_CODE;

  /** `method` is the request's name, a fixed word from the protocol, never anything a user wrote. */
  constructor(method: string, byteCount: number, options?: { cause?: unknown }) {
    super(`The host's answer to ${method} is too large to send back (${byteCount} bytes).`, options);
    this.name = HOST_REPLY_TOO_LARGE_ERROR_NAME;
  }
}
