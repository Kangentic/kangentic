/**
 * Keeps an agent session id that Kangentic itself sent (a task description that quotes an earlier
 * session, a column message, a pasted opening) from being read back as the session's own id. The
 * terminal echoes what is sent, and an adapter's `fromOutput` takes the first id it sees
 * (GitHub #392).
 *
 * An adapter's matcher stays the only place that knows what its ids look like. This removes a sent
 * id from the text and asks the matcher again, so the agent's real banner after it still counts.
 *
 * Pure, and imports nothing: the pty host and the SSH helper bundle it with the scanner.
 */

/** Shorter runs are words and numbers, never a session id. */
const MIN_TOKEN_LENGTH = 8;

/**
 * A sent run this long that opens a match is the sent id with screen text stuck to its end: a
 * full-screen agent moves the cursor instead of printing a space, and the escape is stripped.
 * Long enough that a bare prefix such as `session_` never hides a real id.
 */
const MIN_GLUED_TOKEN_LENGTH = 16;

const ID_RUN = /[A-Za-z0-9_-]+/g;
const LEADING_ID_RUN = /^[A-Za-z0-9_-]+/;
/** Neither whitespace nor an id character, so a label before it cannot join the next id. */
const REMOVED_ID = '#';

/** The runs of `text` that could be, or contain, a session id: distinct, in lower case. */
export function quotedIdTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const run of text.match(ID_RUN) ?? []) {
    if (run.length >= MIN_TOKEN_LENGTH && /[0-9_]/.test(run)) tokens.add(run.toLowerCase());
  }
  return [...tokens];
}

/**
 * The part of a matched id that came from sent text, or null when none did. A sent run counts when
 * it contains the match (an id cut at a chunk's end or wrapped onto the next row, or one glued to
 * an escaped `\n` in the command), or when the match starts with it.
 */
function sentPartOf(matchedId: string, tokens: readonly string[]): string | null {
  const lowerCased = matchedId.toLowerCase();
  if (tokens.some((token) => token.includes(lowerCased))) return matchedId;
  const opening = tokens.find((token) => token.length >= MIN_GLUED_TOKEN_LENGTH && lowerCased.startsWith(token));
  return opening === undefined ? null : matchedId.slice(0, opening.length);
}

/** True when `capturedId` is an id Kangentic sent to the session. */
export function isQuotedSessionId(capturedId: string, tokens: readonly string[]): boolean {
  const matchedId = LEADING_ID_RUN.exec(capturedId)?.[0];
  return matchedId !== undefined && sentPartOf(matchedId, tokens) !== null;
}

/**
 * Run an adapter's `fromOutput` over `text`, passing over every id in `tokens`. Returns the first
 * id Kangentic did not send, or null.
 */
export function matchUnquotedSessionId(
  text: string,
  fromOutput: (text: string) => string | null,
  tokens: readonly string[],
): string | null {
  let remaining = text;
  for (;;) {
    const capturedId = fromOutput(remaining);
    if (!capturedId || tokens.length === 0) return capturedId;
    // A matcher that takes any non-space run (`\S+`) picks up the quote or bracket after the id.
    const matchedId = LEADING_ID_RUN.exec(capturedId)?.[0];
    const sentPart = matchedId === undefined ? null : sentPartOf(matchedId, tokens);
    if (sentPart === null) return capturedId;
    // An adapter that rewrites what it matched gives an id the text does not hold. Nothing can be
    // removed then, and asking again would give the same answer for ever.
    if (!remaining.includes(sentPart)) return null;
    remaining = remaining.replaceAll(sentPart, REMOVED_ID);
  }
}
