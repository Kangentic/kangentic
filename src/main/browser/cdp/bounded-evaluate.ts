import type { WebContents } from 'electron';
import { runtimeEvaluate } from './cdp';

/** How long JavaScript may hold the guest before it is abandoned. */
const EVALUATE_TIMEOUT_MS = 20_000;

/**
 * `runtimeEvaluate`, bounded, in the shape that function already returns.
 *
 * A timeout is reported as an ordinary evaluation error rather than thrown, so
 * `kangentic_browser_eval` surfaces `evaluate-failed` exactly as it does for a
 * page exception. Abandons rather than cancels: CDP offers no way to cancel an
 * in-flight `Runtime.evaluate`, so the expression may still settle later - what
 * matters is that the guest's drive lock is released.
 */
export async function boundedEvaluate(
  webContents: WebContents,
  expression: string,
): Promise<{ value: unknown; error: string | null }> {
  let timer: NodeJS.Timeout | undefined;
  const bounded = new Promise<{ value: null; error: string }>((resolve) => {
    timer = setTimeout(
      () => resolve({
        value: null,
        error: `The expression did not settle within ${EVALUATE_TIMEOUT_MS / 1000}s and was abandoned. It probably awaits a promise that never resolves.`,
      }),
      EVALUATE_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([runtimeEvaluate(webContents, expression), bounded]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
