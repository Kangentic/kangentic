import { useEffect } from 'react';
import type { PopOutKind } from '../../shared/pop-out/pop-out';
import { reportRendererFailure } from '../utils/renderer-failure';

function reportDemand(kind: PopOutKind, wanted: boolean): void {
  window.electronAPI.popOut.setPrewarmDemand(kind, wanted).catch((error: unknown) => {
    // Only the head start is lost: an open still builds its own window.
    reportRendererFailure('pop_out', 'prewarm_demand', error);
  });
}

/**
 * Tell main that an open of `kind` is likely for as long as `wanted` holds, so
 * it keeps one hidden window of that kind booted and the open shows at once.
 * Only a kind marked `prewarm` in the shared list is kept warm; main ignores
 * the rest.
 *
 * Pass the same condition that makes the open possible on screen, and nothing
 * wider: a hidden renderer costs memory for as long as the condition holds.
 * Main counts the asks of each window, debounces the build and keeps the warm
 * window a while after the last ask is withdrawn, so a caller reports its own
 * state plainly and needs no timer of its own. A reload runs no cleanup, and
 * main drops a window's asks when its page goes away.
 */
export function usePopOutPrewarm(kind: PopOutKind, wanted: boolean): void {
  useEffect(() => {
    if (!wanted) return undefined;
    reportDemand(kind, true);
    return () => {
      reportDemand(kind, false);
    };
  }, [kind, wanted]);
}
