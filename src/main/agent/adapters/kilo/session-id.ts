/**
 * The shape of a Kilo session id. Measured on 7.8.40 an id is `ses_` and 26
 * letters and digits; the pattern takes 8 to 64, so a release that changes the
 * length still reads, and anything else (a path, text with spaces) does not.
 * Every reader of an id from the plugin or the CLI's output checks it here.
 */
export const KILO_SESSION_ID_SOURCE = 'ses_[A-Za-z0-9]{8,64}';

const KILO_SESSION_ID = new RegExp(`^${KILO_SESSION_ID_SOURCE}$`);

/** Whether a value is a Kilo session id. */
export function isKiloSessionId(value: unknown): value is string {
  return typeof value === 'string' && KILO_SESSION_ID.test(value);
}
