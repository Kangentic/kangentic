/**
 * Whether this computer had a working network, as a launch report's `network` tag
 * (Sentry DESKTOP-2E and 2G: a Claude `--resume` that read never_started on a
 * machine with no working DNS, and whose retry then read recovered, with nothing
 * in either event saying the network was down).
 *
 * Electron documents a `true` from `net.isOnline()` as inconclusive: it means only
 * that some interface is up. So a `true` is followed by a lookup of the one host
 * the updater already resolves, which adds no new destination. The lookup's name,
 * its answer and any address never leave: the tag is one of four fixed words.
 *
 * `dns.lookup` is getaddrinfo, which runs on libuv's thread pool, and a stalled
 * resolver holds a thread for as long as it stalls. So every caller shares one
 * lookup in flight, and an answer is reused for `NETWORK_CHECK_REUSE_MS`: a burst
 * of launches on a machine with a stalled resolver holds one thread, not one each.
 *
 * Measured with Claude Code 2.1.335 (`scripts/probe-claude-startup-screens.js`, the
 * resume cells): a resume with every request sent to a proxy that never answers, or
 * to one whose name cannot resolve, still drew its screen, ran SessionStart and its
 * status line within 2.1 s. So an offline start is not a hang this tag explains on
 * its own, and the report sends it rather than holding the event back.
 */
import dns from 'node:dns';
import { net } from 'electron';

/** What the check found. `unknown` is a failure that says nothing about names, or no check at all. */
export type NetworkState = 'online' | 'offline' | 'no_dns' | 'unknown';

/** The host the updater already resolves, so the check reaches nowhere new. */
const NETWORK_CHECK_HOST = 'github.com';

/** How long a lookup may take before the check reads `no_dns`, as a resolver that stalls. */
export const NETWORK_LOOKUP_BOUND_MS = 3_000;

/** How long one answer stands for every launch that asks. */
export const NETWORK_CHECK_REUSE_MS = 10_000;

/** The resolver's own words for a name it could not resolve. */
const NAME_FAILURE_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'ENODATA', 'ESERVFAIL', 'ETIMEOUT']);

let checkInFlight: Promise<NetworkState> | null = null;
let lastAnswer: { state: NetworkState; at: number } | null = null;

/**
 * Whether getaddrinfo still holds a thread for a lookup this module started. The
 * bound answers callers but cannot cancel the lookup, so a check that finds one
 * still out reads `no_dns` and starts none: a resolver that stalls for minutes
 * holds one thread, not one more every `NETWORK_CHECK_REUSE_MS`.
 */
let lookupOutstanding = false;

/** Electron's own reading, false only when it is sure there is no network. */
function systemSaysOffline(): boolean {
  try {
    return typeof net?.isOnline === 'function' && !net.isOnline();
  } catch {
    // report-ok: an app that is not ready yet cannot say. The lookup below still answers.
    return false;
  }
}

function lookupState(): Promise<NetworkState> {
  if (lookupOutstanding) return Promise.resolve('no_dns');
  return new Promise((resolve) => {
    const bound = setTimeout(() => resolve('no_dns'), NETWORK_LOOKUP_BOUND_MS);
    bound.unref?.();
    lookupOutstanding = true;
    try {
      dns.lookup(NETWORK_CHECK_HOST, (error) => {
        lookupOutstanding = false;
        clearTimeout(bound);
        if (!error) resolve('online');
        else resolve(typeof error.code === 'string' && NAME_FAILURE_CODES.has(error.code) ? 'no_dns' : 'unknown');
      });
    } catch {
      // report-ok: a lookup that cannot even start is an answer for the tag, `unknown`.
      lookupOutstanding = false;
      clearTimeout(bound);
      resolve('unknown');
    }
  });
}

/** The last answer while it still stands (`NETWORK_CHECK_REUSE_MS`), else null. */
function standingAnswer(): NetworkState | null {
  return lastAnswer && Date.now() - lastAnswer.at <= NETWORK_CHECK_REUSE_MS ? lastAnswer.state : null;
}

/** The network as it is now. Never rejects. */
export function networkStateNow(): Promise<NetworkState> {
  const standing = standingAnswer();
  if (standing) return Promise.resolve(standing);
  if (checkInFlight) return checkInFlight;
  const check = systemSaysOffline() ? Promise.resolve<NetworkState>('offline') : lookupState();
  checkInFlight = check.then((state) => {
    lastAnswer = { state, at: Date.now() };
    checkInFlight = null;
    return state;
  });
  return checkInFlight;
}

/** The last answer while it still stands (`NETWORK_CHECK_REUSE_MS`), for a report that cannot wait. */
export function networkStateIfKnown(): NetworkState | null {
  return standingAnswer();
}

/** For tests: forget the answer and any lookup in flight. */
export function resetNetworkState(): void {
  checkInFlight = null;
  lastAnswer = null;
  lookupOutstanding = false;
}
