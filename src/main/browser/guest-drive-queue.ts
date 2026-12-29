import PQueue from 'p-queue';

/**
 * Serializes CDP drives against ONE guest.
 *
 * Nothing used to. `withGuest` gated policy, resolved the pane, attached CDP and
 * ran, with no mutex and no per-guest queue, so concurrent callers interleaved
 * against a single guest. Multi-command sequences are the visible damage:
 * `typeText` awaits three dispatches PER CHARACTER, `clickAtCenterOfSelector` is
 * mouseMoved -> mousePressed -> mouseReleased awaited separately, and
 * `dragFromTo` is a press, N moves, and a release. Two callers overlapping any
 * of those produce interleaved input against one page, and neither of them can
 * tell.
 *
 * The refcount in `agent-input-signal.ts` is NOT this. It dedupes the renderer
 * ANNOUNCEMENT so an overlapping burst emits two pushes rather than two per
 * call; its own comment ("two tool calls can overlap on one pane") is direct
 * evidence that overlap was expected and unguarded.
 *
 * ## What this does not fix, stated plainly
 *
 * A mutex serializes COMMANDS, not INTENT. It cannot stop caller A navigating
 * away from the page caller B is midway through verifying - only separate
 * guests do that. And it cannot unwedge the transport: `captureScreenshot`
 * races its command against a timeout and ABANDONS rather than cancels it. On
 * Electron 41 a capture against a non-composited guest then head-of-line-blocked
 * the per-guest CDP queue, whatever this lock did. On Electron 45 the next
 * command still answers (measured, task #952; see `cdp.ts`).
 *
 * ## Why a call is bounded
 *
 * An unbounded FIFO turns one stuck holder into every later caller's problem,
 * which is strictly worse than the interleaving it replaces. So a drive that
 * cannot acquire within the bound refuses with an actionable error instead of
 * hanging. The bodies themselves are bounded separately (screenshot limits its
 * page reads and its capture, navigate is raced, and `wait` acquires per poll
 * rather than holding across its whole timeout).
 *
 * The same timer also answers a call whose body has started and not finished,
 * such as a click on a page busy in its own code. That body is not stopped, so
 * its error says the call may still complete.
 */

/**
 * How long a call has before it is answered with `GuestBusyError`: its time in
 * the queue and its body's running time together.
 *
 * Comfortably above the slowest bounded body (a navigation, at
 * NAVIGATE_TIMEOUT_MS) so a normal queued call always waits rather than
 * refusing, while a genuinely stuck guest still surfaces within one agent turn
 * instead of hanging forever.
 */
export const GUEST_DRIVE_WAIT_TIMEOUT_MS = 30_000;

/**
 * Raised when a drive ran out of time, in the queue or in its own body.
 *
 * `bodyStarted` tells the two apart. One message served both and blamed another
 * agent for a call that was itself waiting on the page.
 */
export class GuestBusyError extends Error {
  constructor(waitedMs: number, readonly bodyStarted: boolean = false) {
    const seconds = Math.round(waitedMs / 1000);
    super(
      bodyStarted
        ? `This call started but had not finished ${seconds}s after it was sent. The page may be busy in its ` +
          'own code. The call was not cancelled and may still complete, so check the page before sending it again.'
        : `This call waited ${seconds}s for its turn on the Browser pane. Another agent may be driving it, or an ` +
          'earlier call of yours may still be waiting on the page. Retry. A task has exactly one browser ' +
          'surface, so there is no second one to take: if another agent keeps holding it, the agents working ' +
          'on this task need to coordinate rather than each assume exclusive control.',
    );
    this.name = 'GuestBusyError';
  }
}

const guestQueues = new Map<number, PQueue>();

/**
 * Run `fn` with exclusive access to the guest identified by `webContentsId`.
 *
 * Keyed on the GUEST, not the pane or the caller: the guest is what CDP
 * commands actually contend over, and it is the identity that stays correct
 * when a pane re-registers under a rotated session id.
 *
 * `onIdle` runs once no drive is left running or queued for the guest, and never
 * while one is. It follows the BODY, not the answer: a call answered with
 * `GuestBusyError` whose body is still running has not left the guest idle.
 */
export async function withGuestDriveLock<T>(
  webContentsId: number,
  fn: () => Promise<T>,
  timeoutMs: number = GUEST_DRIVE_WAIT_TIMEOUT_MS,
  onIdle?: () => void,
): Promise<T> {
  let queue = guestQueues.get(webContentsId);
  if (!queue) {
    queue = new PQueue({ concurrency: 1 });
    guestQueues.set(webContentsId, queue);
  }
  const heldQueue = queue;

  const startedWaitingAt = Date.now();
  let timedOut = false;
  let bodyStarted = false;
  let timer: NodeJS.Timeout | undefined;

  // Only a call still queued is dropped. Once `fn` starts it runs to completion,
  // whatever its caller was told: abandoning a half-dispatched click or a
  // partly-typed string mid-flight would leave the page in exactly the torn
  // state this lock exists to prevent.
  const acquired = heldQueue.add(async () => {
    if (timedOut) return undefined as T;
    bodyStarted = true;
    return fn();
  }) as Promise<T>;

  const bounded = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new GuestBusyError(Date.now() - startedWaitingAt, bodyStarted));
    }, timeoutMs);
    timer.unref?.();
  });

  // Attached before the race so a rejection that loses it is still observed.
  acquired.catch(() => {}).finally(() => {
    if (heldQueue.size === 0 && heldQueue.pending === 0) {
      guestQueues.delete(webContentsId);
      onIdle?.();
    }
  });

  try {
    return await Promise.race([acquired, bounded]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How many drives are queued or running for a guest. */
export function guestDriveDepth(webContentsId: number): number {
  const queue = guestQueues.get(webContentsId);
  if (!queue) return 0;
  return queue.size + queue.pending;
}

/**
 * Drop every queue.
 *
 * Test seam, mirroring `resetAgentInputSignalForTests`. The unit suite reuses a
 * fixed `webContentsId` across tests against the real registry singleton, so a
 * module-level map leaks state between them without this.
 */
export function resetGuestDriveQueuesForTests(): void {
  guestQueues.clear();
}
