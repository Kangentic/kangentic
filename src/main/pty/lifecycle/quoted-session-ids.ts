/**
 * Keeps an agent session id that Kangentic itself sent (a task description that quotes an earlier
 * session, a column message, a pasted opening) from being read back as the session's own id. The
 * terminal echoes what is sent, and an adapter's `fromOutput` takes the first id it sees
 * (GitHub #392).
 *
 * An adapter's matcher stays the only place that knows what its ids look like. This removes a sent
 * id from the text and asks the matcher again, so the agent's real banner after it still counts.
 *
 * Pure, and imports nothing. The pty host and the SSH helper bundle it with the scanner.
 */

/** Shorter runs are words and numbers, never a session id. */
const MIN_TOKEN_LENGTH = 8;

/**
 * A sent run this long that opens a match is the sent id with screen text stuck to its end. A
 * full-screen agent moves the cursor instead of printing a space, and the escape is stripped.
 * Long enough that a bare prefix such as `session_` never hides a real id.
 */
const MIN_GLUED_TOKEN_LENGTH = 16;

/**
 * The same for a match as long as the sent id. Longer, because two real ids of one kind have the same
 * length, and two made close together can share their opening, a timestamp (12 characters after `ses_`).
 */
const MIN_SAME_LENGTH_OPENING = 20;

const ID_RUN = /[A-Za-z0-9_-]+/g;
const LEADING_ID_RUN = /^[A-Za-z0-9_-]+/;
/**
 * A run behind an escaped newline, return or tab, as PowerShell (a backtick) and ANSI-C quoting (a
 * backslash) write one. The escape's letter is not part of the id, which the screen shows without it.
 */
const ESCAPED_ID_RUN = /[`\\][nrt]([A-Za-z0-9_-]+)/g;
/** Neither whitespace nor an id character, so a label before it cannot join the next id. */
const REMOVED_ID = '#';

/**
 * The runs of `text` that could be, or contain, a session id, distinct and in lower case.
 * `ownSessionId` is the id the session already has. It is left out, because a resume's command holds it.
 */
export function quotedIdTokens(text: string, ownSessionId?: string | null): string[] {
  const tokens = new Set<string>();
  // A run behind an escape is kept with its letter too, since a backtick can also be a Markdown quote.
  const runs = [...(text.match(ID_RUN) ?? []), ...Array.from(text.matchAll(ESCAPED_ID_RUN), (match) => match[1])];
  for (const run of runs) {
    if (run.length >= MIN_TOKEN_LENGTH && /[0-9_]/.test(run)) tokens.add(run.toLowerCase());
  }
  const found = [...tokens];
  return ownSessionId ? found.filter((token) => !isQuotedSessionId(ownSessionId, [token])) : found;
}

/** How many characters `left` and `right` open with alike. */
function sharedOpeningLength(left: string, right: string): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) length += 1;
  return length;
}

/**
 * The part of a matched id that came from sent text, or null when none did. A sent run counts when
 * it contains the match (an id cut at a chunk's end or wrapped onto the next row, or one glued to
 * an escaped `\n` in the command), or when the match opens with it or with a long piece of it (an
 * id the screen cut short, with other text stuck to the cut).
 */
function sentPartOf(matchedId: string, tokens: readonly string[]): string | null {
  const lowerCased = matchedId.toLowerCase();
  if (tokens.some((token) => token.includes(lowerCased))) return matchedId;
  for (const token of tokens) {
    const shared = sharedOpeningLength(lowerCased, token);
    const enough = lowerCased.length === token.length ? MIN_SAME_LENGTH_OPENING : MIN_GLUED_TOKEN_LENGTH;
    if (shared >= enough) return matchedId.slice(0, shared);
  }
  return null;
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
