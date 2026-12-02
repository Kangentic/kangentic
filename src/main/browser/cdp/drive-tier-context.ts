import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserCapability } from '../browser-pane-driver';

/**
 * The capability tier of the `withGuest` body that is running, so the CDP input
 * primitives can refuse to run under `observe`.
 *
 * An observe call leaves the pane to the user: it raises no agent-input signal,
 * so no veil, no pointer block, no key routing and no passkey arm. That holds
 * only while an observe body sends nothing that acts on the page. This guard is
 * what keeps it true, in place of the old argument that a tier list in
 * `withGuest` would go stale. A new observe tool that reaches an input primitive
 * fails its first call with `ObserveTierInputError`, rather than typing into a
 * page the user is signing in to. See `.claude/rules/agent-driven-focus.md`.
 *
 * Async context rather than an argument, because the primitives sit several
 * helper calls below the tool body, and rather than a per-guest flag, because a
 * flag would have to know which of two overlapping calls on one guest it belongs
 * to. Outside any `withGuest` body (the dev inspection bridge, main's own
 * callers) nothing is restricted.
 */
const activeDriveTier = new AsyncLocalStorage<BrowserCapability>();

/** Run a `withGuest` body under its capability tier. */
export function runWithDriveTier<Result>(capability: BrowserCapability, body: () => Promise<Result>): Promise<Result> {
  return activeDriveTier.run(capability, body);
}

/** An observe-tier body reached a primitive that acts on the page. A code defect, never the page's. */
export class ObserveTierInputError extends Error {
  constructor(primitive: string) {
    super(`${primitive} was called from an observe-tier browser tool. Observe tools leave the pane to the user and must not act on the page.`);
    this.name = 'ObserveTierInputError';
  }
}

/**
 * Called by every CDP primitive that acts on the page (input dispatch, a scroll)
 * before it sends anything. Throws under the observe tier.
 */
export function assertMayActOnPage(primitive: string): void {
  if (activeDriveTier.getStore() === 'observe') throw new ObserveTierInputError(primitive);
}
