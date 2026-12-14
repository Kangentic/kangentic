/**
 * The sentence `HelperServer.vetPeer` returns when another installation holds the host.
 * The link may wrap it (`the peer hung up: ...`). The board strip and the status book both
 * match these words, so a wording change has to keep them.
 */
export const HOST_HELD_BY_ANOTHER_INSTALLATION = 'in use by another Kangentic installation';

export function hostHeldByAnotherInstallation(detail: string | null): boolean {
  return detail !== null && detail.includes(HOST_HELD_BY_ANOTHER_INSTALLATION);
}
