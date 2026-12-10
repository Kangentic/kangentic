import { useEffect, useState } from 'react';
import { beginSpinnerWait, endSpinnerWait, spinnerWaitRemainingMs } from '../utils/spinner-wait';

/**
 * Whether a loading element has waited long enough to draw its spinner. False
 * for the first 200 ms of an unbroken wait, then true (`utils/spinner-wait.ts`).
 *
 * The first render reads the clock without joining it, so an element that
 * replaces another one late in the same wait draws its spinner on its first
 * commit, with no empty frame between the two. The timer is a JS one: the
 * Animations setting zeroes CSS animation durations, so no CSS delay can be
 * the clock.
 */
export function useSpinnerWait(): boolean {
  const [waited, setWaited] = useState(() => spinnerWaitRemainingMs(performance.now()) <= 0);
  useEffect(() => {
    const remainingMs = beginSpinnerWait(performance.now());
    // Always armed: the wait may have run out between the render and this effect.
    const timer = setTimeout(() => setWaited(true), remainingMs);
    return () => {
      clearTimeout(timer);
      endSpinnerWait(performance.now());
    };
  }, []);
  return waited;
}
