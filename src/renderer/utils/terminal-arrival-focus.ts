/**
 * Who may take keyboard focus when a terminal ARRIVES.
 *
 * A terminal "arrives" when it finishes mounting or replaying: the deferred-init
 * `focus()`, the mount-time scrollback replay, and any reload the host did not opt
 * out of. Those are programmatic events, not user gestures, and more than one can
 * land in the same handful of frames - opening a task detail evicts the bottom
 * panel's selected session, so the panel mounts a fresh terminal for a DIFFERENT
 * session at the same moment the detail window mounts its own. Both then fetch
 * scrollback, which main delays 150-400ms while the agent's TUI repaint settles.
 * Every one of those paths used to end in an unconditional `xterm.focus()`, so
 * whichever replay resolved LAST won, and the user's keystrokes went to whichever
 * agent that happened to be.
 *
 * THE INVARIANT: at most one terminal takes focus on arrival, which one is
 * decided by user-intent STATE, never by replay order or rAF order, and never one
 * the user cannot see (tier 0: covered by a dialog or an overlay). Each tier
 * below is EXCLUSIVE - a tier that resolves an answer decides, allowing if it
 * matches and DENYING if it does not. It never falls through to a lower tier.
 * Non-exclusive tiers degrade straight back into a race, because two terminals
 * arriving in the same frame would both find themselves permitted.
 *
 * Genuinely user-initiated focus does NOT come through here and stays
 * unconditional: pointer-down on a window frame, a file drop on a terminal, the
 * maximize/restore re-homing, and the imperative `focus()` those use.
 *
 * An agent never reaches this arbiter by opening a window, because it never
 * opens one: `kangentic_browser_open_pane` mounts its pane in a window born
 * parked, which holds no focus and no terminal. The wider rule that an agent
 * never moves the user's focus at all, including the CDP input path, lives in
 * `.claude/rules/agent-driven-focus.md`.
 *
 * Naming note: "focused" is already taken in this codebase. `focused-terminals.ts`
 * owns the PTY-STREAM focused set (which sessions main forwards bytes for, several
 * at once), and `focused-sessions.ts` derives it. This module is about KEYBOARD
 * focus, and exactly one terminal can hold that, so it uses its own vocabulary.
 *
 * Known boundary, deliberately not closed: click into the bottom panel's xterm
 * body (rather than its tab) while a detail window still holds `focusedWindowId`,
 * and that window's terminal then arrives - tier 2 allows the steal. It is narrow,
 * because the window must have just opened for its terminal to still be arriving,
 * which means the user just clicked it. Closing it would need a claim on
 * panel-pane pointer-down, which brings a stale-claim edge of its own.
 */

import { allWindowManagers } from '../window-manager/store/window-store';
import { resolveFocusedWindowTerminal, type FocusedWindowTerminal } from './dictation-target';
import { traceTerminalRenderer } from './terminal-grid-registry';
import { sharedModuleState } from '../stores/hmr-store-pin';

/**
 * Backstop only. The fingerprint below is what actually supersedes a claim; this
 * bounds the one case the fingerprint cannot see - a claim set for a terminal that
 * never mounts at all, which would otherwise deny every later arrival for as long
 * as no window opens, focuses, or closes.
 *
 * It must never RACE the mount it is waiting for, which is what makes the value
 * large rather than tight. A claim is made by a gesture naming a terminal that does
 * not exist yet, and the gap to its arrival is a CSS transition, a React render, an
 * xterm + WebGL construct, and an async scrollback fetch main deliberately delays
 * 150-400ms for the TUI repaint to settle. That is roughly 250-650ms on a healthy
 * machine, but it is work, so it stretches with load - and if the deadline lapses
 * first, the arriving terminal is denied and the user's expand/tab click silently
 * does not move focus.
 *
 * This was 4000ms and shipped as an intermittently failing CI test
 * (`terminal-arrival-focus.spec.ts`, the panel re-expand case). Measured against
 * that spec with CPU throttling: 238-267ms unthrottled, 3512-4023ms at 20x (right
 * at the old edge, where the second of the two focus attempts was already being
 * denied), and 4605-5897ms at 25x, which reproduced the failure exactly. A CI
 * runner under load is well inside that range; a user on a slow machine is the same
 * bug without a test to report it.
 *
 * So the value is chosen to be longer than any mount, not tuned to a measurement:
 * nothing takes 30s to mount, and a user whose click produced no terminal for 30s
 * has moved on. Do NOT tighten it back toward the observed mount times - the margin
 * IS the fix. If a bound tighter than "clearly longer than any mount" is ever
 * wanted, anchor it to the claimed terminal's own mount rather than to the gesture,
 * which removes the guess instead of re-tuning it.
 */
export const ARRIVAL_CLAIM_TTL_MS = 30_000;

/** How long one granted arrival suppresses a DIFFERENT session's arrival while
 *  nothing else resolves. Only reachable in tier 3. */
export const ARRIVAL_BURST_MS = 500;

/** A user gesture that named a session before its terminal existed. */
export interface ArrivalFocusClaim {
  sessionId: string;
  /** Window-layer focus identity at gesture time, so any later window
   *  open/focus/close supersedes this claim with no subscription. */
  fingerprint: string;
  at: number;
}

export type ArrivalFocusReason =
  | 'hidden'
  | 'claim'
  | 'claim-mismatch'
  | 'window'
  | 'window-mismatch'
  | 'occupied'
  | 'burst-taken'
  | 'unclaimed';

export interface ArrivalFocusInput {
  sessionId: string;
  /** False when the arriving terminal is covered or has no size, so the user
   *  cannot see it: a modal dialog's backdrop, the Agent Monitor overlay over the
   *  bottom panel, another window. See `isArrivingTerminalVisible`. True when the
   *  host gave no element to judge. */
  terminalVisible: boolean;
  claim: ArrivalFocusClaim | null;
  now: number;
  windowFocusFingerprint: string;
  /** Null when NO terminal-hosting window is focused in any layer. A non-null
   *  entry whose `sessionId` is null means a window owns the user's attention but
   *  has not spawned a session yet, which still denies everyone else. */
  focusedWindowTerminal: FocusedWindowTerminal | null;
  focusIsInTypingSurface: boolean;
  lastGrant: { sessionId: string; at: number } | null;
}

export interface ArrivalFocusDecision {
  allow: boolean;
  reason: ArrivalFocusReason;
}

/**
 * Which arrival path is asking. One mount produces several decisions, and in the
 * trace ring they were otherwise indistinguishable - `{allow, reason}` alone
 * cannot say whether the host's mount frame asked and was denied or never ran.
 *
 * `replay-watchdog` and `replay-error` are the PRE-EMPTION paths: they ask on
 * behalf of an arrival whose own decision was cancelled before it could run. See
 * `useTerminal`'s `focusOnArrival`.
 */
export type ArrivalFocusSite =
  | 'tab-init'
  | 'deferred-init'
  | 'mount-replay'
  | 'reload'
  | 'replay-watchdog'
  | 'replay-error';

/**
 * PURE. The whole decision, with no store or DOM reads, so every tier and every
 * exclusivity edge is testable directly.
 */
export function resolveArrivalFocus(input: ArrivalFocusInput): ArrivalFocusDecision {
  // Tier 0: a terminal the user cannot see never takes keyboard focus, whatever
  // a lower tier would say. Measured: with a Delete confirm open on the board, and
  // with the Agent Monitor overlay over the bottom panel, the panel terminal's
  // overlay-lift reload reached tier 3 (no window focused, focus on a <button>,
  // not a typing surface) and took focus out from under the dialog or the
  // overlay. The user's next Escape then went to the agent's TUI instead of
  // closing what they were looking at.
  //
  // Above the claim on purpose. A claim is not consumed on grant and lives up to
  // ARRIVAL_CLAIM_TTL_MS, so a reload of a tab the user clicked earlier can arrive
  // after a dialog has opened over it. Denying only ever answers for THIS
  // terminal, so it cannot let another one win the race.
  if (!input.terminalVisible) return { allow: false, reason: 'hidden' };

  // Tier 1: a user gesture named a session. Still live only while the window
  // layers have not moved focus since (a later open/focus/close changes the
  // fingerprint) and the backstop TTL has not lapsed. The TTL is deliberately far
  // longer than any mount takes, so a slow arrival is granted rather than raced;
  // see ARRIVAL_CLAIM_TTL_MS.
  const { claim } = input;
  if (claim && claimIsLive(claim, input.windowFocusFingerprint, input.now)) {
    return claim.sessionId === input.sessionId
      ? { allow: true, reason: 'claim' }
      : { allow: false, reason: 'claim-mismatch' };
  }

  // Tier 2: a terminal-hosting window holds window-layer focus. That window is
  // where the user is working, so only its terminal may arrive into focus.
  if (input.focusedWindowTerminal) {
    return input.focusedWindowTerminal.sessionId === input.sessionId
      ? { allow: true, reason: 'window' }
      : { allow: false, reason: 'window-mismatch' };
  }

  // Tier 3: nothing owns the user's attention. Cold start, a hard reload, and the
  // bottom panel with no windows open all land here.
  //
  // The test is "is focus in a typing surface", NOT "is focus orphaned". After
  // clicking a panel tab or the collapse chevron, `document.activeElement` is that
  // <button>, so an orphan test would deny the most common interaction in the app.
  // A <button> is not a typing surface; `.xterm-helper-textarea` is a <textarea>,
  // so an arriving terminal still never yanks focus out of one being typed in.
  if (input.focusIsInTypingSurface) return { allow: false, reason: 'occupied' };

  // Several terminals can reach tier 3 together (a workspace restore that
  // persisted no focused window). One winner, rather than last-rAF-wins.
  if (
    input.lastGrant
    && input.lastGrant.sessionId !== input.sessionId
    && input.now - input.lastGrant.at <= ARRIVAL_BURST_MS
  ) {
    return { allow: false, reason: 'burst-taken' };
  }

  return { allow: true, reason: 'unclaimed' };
}

// hmr-safe is NOT enough here: a Fast Refresh mid-gesture would drop a live claim
// and let the wrong terminal win, and a claim made through one copy of this module
// has to be read by the other. So both live in one shared object (Pattern A).
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const arrivalFocusState = sharedModuleState<{
  claim: ArrivalFocusClaim | null;
  lastGrant: { sessionId: string; at: number } | null;
}>(hotData, 'terminalArrivalFocus', () => ({ claim: null, lastGrant: null }));

/**
 * Window-layer focus identity across every layer. Opening, focusing, or closing
 * any window moves it, which is exactly when a pending claim should stop applying:
 * a TTL alone would reintroduce the bug in reverse (click a panel tab, open a
 * detail inside the TTL, and focus would stay on the panel).
 */
export function windowFocusFingerprint(): string {
  const parts: string[] = [];
  for (const manager of allWindowManagers) {
    parts.push(`${manager.options.idPrefix}:${manager.store.getState().focusedWindowId ?? ''}`);
  }
  return parts.join('|');
}

/**
 * Record that a user gesture named this session's terminal before it existed.
 *
 * Needed because the bottom panel is not a window: clicking its tab does not move
 * any layer's `focusedWindowId`, so tier 2 would deny it forever while a detail
 * window is open. Passing null clears any standing claim.
 *
 * Deliberately NOT consumed on grant. One arrival legitimately fires focus more
 * than once (the deferred-init rAF, then the mount replay), and those are all the
 * same user intent; the fingerprint and the TTL are what end a claim.
 */
export function claimArrivalFocus(sessionId: string | null): void {
  if (!sessionId) {
    arrivalFocusState.claim = null;
    // Traced so "no claim was standing" reads as a POSITIVE fact in the ring.
    // Inferring it from a missing entry cannot separate a gesture that cleared
    // the claim from a gesture that never ran at all.
    traceTerminalRenderer(null, 'arrival-claim-clear', {});
    return;
  }
  const claim: ArrivalFocusClaim = { sessionId, fingerprint: windowFocusFingerprint(), at: Date.now() };
  arrivalFocusState.claim = claim;
  traceTerminalRenderer(sessionId, 'arrival-claim', { fingerprint: claim.fingerprint });
}

function claimIsLive(claim: NonNullable<ArrivalFocusInput['claim']>, fingerprint: string, now: number): boolean {
  return claim.fingerprint === fingerprint && now - claim.at <= ARRIVAL_CLAIM_TTL_MS;
}

/** Whether a gesture's claim on this session's terminal still holds, for a host that shows the terminal only then. */
export function isArrivalClaimed(sessionId: string): boolean {
  const { claim } = arrivalFocusState;
  return claim?.sessionId === sessionId && claimIsLive(claim, windowFocusFingerprint(), Date.now());
}

/**
 * True while focus sits in something the user could be typing into.
 *
 * Exported because it is not only tier 3's test: any surface that focuses itself
 * on mount and can be mounted BY AN AGENT needs the same guard (see
 * `.claude/rules/agent-driven-focus.md`). `BrowserEmptyState` is the one such
 * consumer today.
 */
export function focusIsInTypingSurface(): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  return active.matches('input, textarea, select, [contenteditable="true"]');
}

/** Where `isArrivingTerminalVisible` probes, as fractions of the terminal's box.
 *  Several points, not just the center, so a small cover (a toast, an open menu)
 *  does not read as the whole terminal being hidden. */
const VISIBILITY_PROBES: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75],
];

/**
 * True when the user can see the arriving terminal: it has a size, and at least
 * one probe point hit-tests to its own pane.
 *
 * Containment is checked against the host pane (`data-terminal-host`), not the
 * xterm element alone, because a host draws its own covers over its terminal (the
 * launch overlay while the agent starts) and those are part of the terminal as far
 * as the user is concerned. Everything outside the pane that answers the hit test
 * covers it: a modal dialog's backdrop, the Agent Monitor overlay, another window.
 * Pointer-events-none layers (the replay veil, the window layers' own roots) are
 * skipped by the hit test, so they never read as covers.
 */
export function isArrivingTerminalVisible(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const pane = element.closest('[data-terminal-host]') ?? element;
  return VISIBILITY_PROBES.some(([fractionX, fractionY]) => {
    const hit = document.elementFromPoint(rect.left + rect.width * fractionX, rect.top + rect.height * fractionY);
    return hit !== null && pane.contains(hit);
  });
}

/**
 * The live gate. Hosts pass this down to `useTerminal` as a predicate, so the hook
 * itself stays surface-agnostic and holds no VALUE import of this module. It does
 * import `ArrivalFocusSite` as a type, which is erased at build and creates no
 * runtime edge - the hook only names which of its own arrival paths is asking, it
 * never reads the policy.
 *
 * `terminalElement` is the arriving terminal (the hook passes its xterm element,
 * a host's own early call passes the div xterm opens into). Null means the caller
 * has nothing to judge, and the terminal counts as visible.
 *
 * A null `sessionId` cannot arrive (both hosts require one before they mount a
 * terminal), so it is permitted rather than given a policy of its own.
 */
export function mayTakeArrivalFocus(
  sessionId: string | null,
  site: ArrivalFocusSite,
  terminalElement: HTMLElement | null = null,
): boolean {
  if (!sessionId) return true;
  const now = Date.now();
  const { claim } = arrivalFocusState;
  const liveFingerprint = windowFocusFingerprint();
  const focusedWindowTerminal = resolveFocusedWindowTerminal();
  const terminalVisible = terminalElement ? isArrivingTerminalVisible(terminalElement) : true;
  const decision = resolveArrivalFocus({
    sessionId,
    terminalVisible,
    claim,
    now,
    windowFocusFingerprint: liveFingerprint,
    focusedWindowTerminal,
    focusIsInTypingSurface: focusIsInTypingSurface(),
    lastGrant: arrivalFocusState.lastGrant,
  });
  // Dev-only ring (see traceTerminalRenderer), so this costs nothing shipped. The
  // decision is the only record of WHY a terminal did or did not take focus, and
  // the next "typed into the wrong terminal" report needs it.
  //
  // The INPUTS ride along because the reason alone is not diagnostic enough. A
  // `claim-mismatch` never said WHICH session was claimed, and a tier-1 miss
  // could not be separated into "no claim was live" and "a claim was live and its
  // fingerprint had moved" - which is exactly the branch a real occurrence has to
  // answer. `site` names the asking path, since one mount decides several times.
  traceTerminalRenderer(sessionId, 'arrival-focus', () => ({
    allow: decision.allow,
    reason: decision.reason,
    site,
    terminalVisible,
    claimSessionId: claim?.sessionId ?? null,
    claimFingerprint: claim?.fingerprint ?? null,
    claimAgeMs: claim ? now - claim.at : null,
    liveFingerprint,
    focusedWindowSessionId: focusedWindowTerminal?.sessionId ?? null,
  }));
  // Only a TIER-3 grant is recorded, because only tier 3 reads it. Tiers 1 and 2
  // are already exclusive - they deny a mismatch outright - so a burst hold adds
  // nothing there and actively misfires: a window that won tier 2 and then closed
  // would leave an unrelated tier-3 arrival denied as `burst-taken` for up to
  // ARRIVAL_BURST_MS with nothing actually contending for focus.
  if (decision.allow && decision.reason === 'unclaimed') {
    arrivalFocusState.lastGrant = { sessionId, at: now };
  }
  return decision.allow;
}
