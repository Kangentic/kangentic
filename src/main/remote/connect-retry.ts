/**
 * When and how soon a host that could not be set up is tried again (#913). Setting a host up installs the
 * program on it over `ssh` before any link exists, and a link retries by itself only once one does. A
 * launch, or a restart of the pty host, with the network down therefore left the host Unreachable until
 * someone pressed Reconnect, though the link's own redial would have found it the moment the network came
 * back.
 *
 * A failure that is the network's is retried, and so is an `ssh` that died with an exit status no script and no
 * `ssh` returns. One a signal ended has no status and is not told from one this app stopped, so only its words count.
 * A sign-in that is refused, a host key that changed and an address that is not valid would fail the same way every time,
 * and trying them again on a timer is how a host's fail2ban bans its owner. Those wait for the person.
 *
 * A build with no program to install is permanent here too, since a development build that lacks it gets it from
 * nobody. In a packaged build the first connect after an update can run before the program's files are on disk
 * (Sentry DESKTOP-8V), so `remote-hosting.ts` tries that one again for `PROGRAM_MISSING_RETRY_MS`.
 *
 * Imports nothing of electron.
 */

/** The first wait, and the cap the doubling stops at. */
export const CONNECT_RETRY_FIRST_MS = 5_000;
export const CONNECT_RETRY_CAP_MS = 60_000;

/** How long a packaged build goes on trying a host its program is missing for. The files came within seconds. */
export const PROGRAM_MISSING_RETRY_MS = 5 * 60_000;

/**
 * `ssh` exits with this when the connection or the sign-in failed. 1 to 254 is the remote command's own.
 */
const SSH_OWN_FAILURE_EXIT_CODE = 255;

/** Whether an `ssh` run's exit status is the failing script's own, so the script did run on the host. */
export function isScriptExitCode(exitCode: number | null): boolean {
  return exitCode !== null && exitCode > 0 && exitCode < SSH_OWN_FAILURE_EXIT_CODE;
}

/**
 * Whether `ssh` itself ended abnormally: a status no script and no `ssh` returns. -1, which Windows gives as
 * 4294967295, is the one seen (Sentry DESKTOP-8T).
 */
function isAbnormalSshExit(exitCode: number | null): boolean {
  return exitCode !== null && (exitCode < 0 || exitCode > SSH_OWN_FAILURE_EXIT_CODE);
}

/** The wait before retry number `attempt` (0 for the first). */
export function connectRetryDelayMs(attempt: number): number {
  return Math.min(CONNECT_RETRY_CAP_MS, CONNECT_RETRY_FIRST_MS * 2 ** Math.max(0, attempt));
}

/**
 * Words that say the failure will not change by itself. A message with one of them is no transient failure. Only the
 * missing program is still tried again, in a packaged build and for a while (above).
 */
const PERMANENT_FAILURE = [
  /permission denied/i,
  /host key verification failed/i,
  /remote host identification has changed/i,
  /too many authentication failures/i,
  /the host address is not valid/i,
  /does not include the program to install/i,
  /checksum/i,
  /glibc/i,
];

/** Words that say the network, not the host's answer, is why. */
const NETWORK_FAILURE = [
  /connection timed out/i,
  /operation timed out/i,
  /timed out/i,
  /connection refused/i,
  /connection reset/i,
  /connection closed/i,
  /could not resolve hostname/i,
  /name or service not known/i,
  /temporary failure in name resolution/i,
  /network is unreachable/i,
  /no route to host/i,
  /host is down/i,
  /kex_exchange_identification/i,
  /ssh_exchange_identification/i,
  /broken pipe/i,
];

/** `exitCode` is how the failing step's `ssh` run ended, when one ran. Its words still win when they name a refusal. */
export function isTransientConnectFailure(message: string, exitCode: number | null = null): boolean {
  if (PERMANENT_FAILURE.some((pattern) => pattern.test(message))) return false;
  return isAbnormalSshExit(exitCode) || NETWORK_FAILURE.some((pattern) => pattern.test(message));
}
