/**
 * The sentence `HelperServer.vetPeer` returns when another installation holds the host.
 * The link may wrap it (`the peer hung up: ...`). The status book matches these English words.
 * The board translates the sentence for the session's language, so a wording change has to
 * keep both this phrase and the message in `host-status-copy.ts`.
 */
export const HOST_HELD_BY_ANOTHER_INSTALLATION = 'in use by another Kangentic installation';

/** The status book's own words when a connection never reports a reason. The board translates this sentence. */
export const HOST_CONNECTION_NOT_UP = 'The connection has not come up.';

const HELD_SENTENCE_PREFIX = `This host is ${HOST_HELD_BY_ANOTHER_INSTALLATION} (`;

export function hostHeldByAnotherInstallation(detail: string | null): boolean {
  return detail !== null && detail.includes(HOST_HELD_BY_ANOTHER_INSTALLATION);
}

/** The other computer's name, from the helper's English sentence, or null when this is some other reason. */
export function ownerLabelHoldingHost(detail: string | null): string | null {
  if (!hostHeldByAnotherInstallation(detail) || detail === null) return null;
  const start = detail.indexOf(HELD_SENTENCE_PREFIX);
  if (start < 0) return null;
  const nameStart = start + HELD_SENTENCE_PREFIX.length;
  const nameEnd = detail.indexOf(')', nameStart);
  if (nameEnd <= nameStart) return null;
  return detail.slice(nameStart, nameEnd);
}
