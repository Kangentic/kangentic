/**
 * Main's half of Stay awake (task #1241): the chokepoint its failures report
 * through, and the one holder `applyRuntimeConfig` reaches when the switch
 * changes. `index.ts` starts the holder through `startStayAwakeOnce`.
 *
 * Main-only: imports analytics.
 */

import { createChokepointReporter, type ChokepointReporter } from '../analytics/handled-report';
import type { StayAwakeBlocker } from './stay-awake-blocker';
import { StayAwakeHolder, attachStayAwakeToSessionManager, type StayAwakeSessionSource } from './stay-awake-holder';

/** Every Stay awake failure, tagged with its `StayAwakeFailureStage`. */
export const stayAwakeReporter: ChokepointReporter = createChokepointReporter('stay_awake');

let registeredHolder: StayAwakeHolder | null = null;

/** Register a holder, or clear it with null (the unit tests do). */
export function setStayAwakeHolder(holder: StayAwakeHolder | null): void {
  registeredHolder = holder;
}

export interface StartStayAwakeOptions {
  sessionManager: StayAwakeSessionSource;
  /** The switch as saved, read only when the holder is built. */
  isEnabled: () => boolean;
  /** Called only when the holder is built, so a later call makes no second blocker. */
  createBlocker: () => StayAwakeBlocker;
}

/**
 * Build the run's holder, attach it to the session manager and register it.
 * Once per run: a dock re-activation runs `createWindow` again, and a second
 * holder would hold a second blocker and listen to every session twice. A later
 * call returns the registered holder and changes nothing.
 */
export function startStayAwakeOnce(options: StartStayAwakeOptions): StayAwakeHolder {
  if (registeredHolder) return registeredHolder;
  const holder = new StayAwakeHolder({
    blocker: options.createBlocker(),
    reporter: stayAwakeReporter,
    enabled: options.isEnabled(),
  });
  attachStayAwakeToSessionManager(holder, options.sessionManager);
  registeredHolder = holder;
  return holder;
}

/** Push the Stay awake switch to the holder. A no-op before it is registered. */
export function applyStayAwakeSetting(enabled: boolean): void {
  registeredHolder?.setEnabled(enabled);
}
