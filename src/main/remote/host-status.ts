import { HOST_CONNECTION_NOT_UP, hostHeldByAnotherInstallation } from '../../shared/remote/host-held';
import type { SshHostConnectionState } from '../../shared/types';

/**
 * Where each SSH host's connection stands, for the settings row and a project's chip (#913).
 *
 * A link reports `connecting`, `connected`, `reconnecting` and `stopped`. A link that keeps retrying for
 * a while is a host the user should hear about, so this book also promotes a connection that has not
 * come up within `unreachableAfterMs` to `unreachable`, keeping the link's own words as the reason. The
 * link goes on retrying underneath and a later `connected` clears it. A setup step that failed (the
 * host's program could not be installed, ssh refused) sets `unreachable` directly with that error.
 *
 * A refusal that this host is in use by another Kangentic installation is unreachable at once, with
 * that sentence as the reason. The helper's hello reports `connected` before the refusal arrives as
 * the next frame, so a `connected` report while the host already reads as held waits
 * `REFUSAL_AFTER_HELLO_MS`. A refusal in that wait keeps the sentence up. A report that stands becomes
 * connected. The link's retries are unchanged either way.
 *
 * Every agent on the host keeps running, and the chip says so by showing the state.
 */

export interface HostConnectionStatus {
  state: SshHostConnectionState;
  detail: string | null;
  /** UTC ISO time the state last changed. */
  since: string;
}

export interface HostStatusBookOptions {
  /** How long a connection may stay down before it reads as unreachable. */
  unreachableAfterMs?: number;
  now?: () => number;
  /** Called after any change, with the host that changed. */
  onChange?: (hostId: string) => void;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_UNREACHABLE_AFTER_MS = 20_000;

/**
 * How long a `connected` report waits when the host already reads as held by another installation.
 * The helper writes its hello before it vets the link, so the client reports connected, and the
 * refusal is the next frame, one round trip later.
 */
export const REFUSAL_AFTER_HELLO_MS = 1_500;

const PEER_HUNG_UP_PREFIX = 'the peer hung up: ';

function textOfLinkDetail(detail: string | null): string | null {
  if (detail === null) return null;
  return detail.startsWith(PEER_HUNG_UP_PREFIX) ? detail.slice(PEER_HUNG_UP_PREFIX.length) : detail;
}

function isHeldByAnotherInstallation(detail: string | null): boolean {
  return hostHeldByAnotherInstallation(textOfLinkDetail(detail));
}

export class HostStatusBook {
  private readonly statuses = new Map<string, HostConnectionStatus>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly connectedHolds = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unreachableAfterMs: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<HostStatusBookOptions['setTimer']>;
  private readonly clearTimer: NonNullable<HostStatusBookOptions['clearTimer']>;

  constructor(private readonly options: HostStatusBookOptions = {}) {
    this.unreachableAfterMs = options.unreachableAfterMs ?? DEFAULT_UNREACHABLE_AFTER_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return timer;
    });
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get(hostId: string): HostConnectionStatus | undefined {
    return this.statuses.get(hostId);
  }

  /** Record a state. `detail` is the reason in ssh's or the helper's own words, or null. */
  set(hostId: string, state: SshHostConnectionState, detail: string | null = null): void {
    // A Reconnect, a setup failure, or a real state change outranks a hello we were still waiting on.
    this.cancelConnectedHold(hostId);
    const previous = this.statuses.get(hostId);
    const stateChanged = previous?.state !== state;
    if (!stateChanged && previous?.detail === detail) return;
    this.statuses.set(hostId, {
      state,
      detail,
      since: stateChanged || !previous ? new Date(this.now()).toISOString() : previous.since,
    });
    this.updateTimer(hostId, state);
    this.options.onChange?.(hostId);
  }

  /**
   * A link's own report of its state. A link redials every few seconds and reports `reconnecting` on
   * each failed try, so once a host has been marked unreachable those reports keep it there and take
   * the newest reason. Otherwise the chip and the strip would flip back every cycle of one outage. A
   * report that this host is in use by another installation marks it unreachable immediately. Only
   * `connected` or `stopped` from the link ends an ordinary outage, or a `set` from a setup step or
   * a Reconnect. A `connected` report while the host reads as held waits out the refusal that follows
   * the helper's hello.
   */
  noteLink(hostId: string, state: SshHostConnectionState, detail: string | null): void {
    const previous = this.statuses.get(hostId);
    if (isHeldByAnotherInstallation(detail)) {
      this.set(hostId, 'unreachable', textOfLinkDetail(detail));
      return;
    }
    if (state === 'connected' && previous?.state === 'unreachable' && isHeldByAnotherInstallation(previous.detail)) {
      this.armConnectedHold(hostId);
      return;
    }
    if (previous?.state === 'unreachable' && (state === 'connecting' || state === 'reconnecting')) {
      this.cancelConnectedHold(hostId);
      if (detail !== null && detail !== previous.detail) {
        this.statuses.set(hostId, { ...previous, detail });
        this.options.onChange?.(hostId);
      }
      return;
    }
    this.set(hostId, state, detail);
  }

  /** Forget a host that was removed. */
  remove(hostId: string): void {
    this.cancelTimer(hostId);
    this.cancelConnectedHold(hostId);
    this.statuses.delete(hostId);
  }

  dispose(): void {
    for (const hostId of [...this.timers.keys()]) this.cancelTimer(hostId);
    for (const hostId of [...this.connectedHolds.keys()]) this.cancelConnectedHold(hostId);
    this.statuses.clear();
  }

  private armConnectedHold(hostId: string): void {
    if (this.connectedHolds.has(hostId)) return;
    this.connectedHolds.set(hostId, this.setTimer(() => {
      this.connectedHolds.delete(hostId);
      const current = this.statuses.get(hostId);
      if (current?.state === 'unreachable' && isHeldByAnotherInstallation(current.detail)) {
        this.set(hostId, 'connected', null);
      }
    }, REFUSAL_AFTER_HELLO_MS));
  }

  private cancelConnectedHold(hostId: string): void {
    const timer = this.connectedHolds.get(hostId);
    if (!timer) return;
    this.clearTimer(timer);
    this.connectedHolds.delete(hostId);
  }

  private updateTimer(hostId: string, state: SshHostConnectionState): void {
    const waiting = state === 'connecting' || state === 'reconnecting';
    if (!waiting) {
      this.cancelTimer(hostId);
      return;
    }
    // One timer per outage: a link that flips between connecting and reconnecting is still the same outage.
    if (this.timers.has(hostId)) return;
    this.timers.set(hostId, this.setTimer(() => {
      this.timers.delete(hostId);
      const current = this.statuses.get(hostId);
      if (current && (current.state === 'connecting' || current.state === 'reconnecting')) {
        this.set(hostId, 'unreachable', current.detail ?? HOST_CONNECTION_NOT_UP);
      }
    }, this.unreachableAfterMs));
  }

  private cancelTimer(hostId: string): void {
    const timer = this.timers.get(hostId);
    if (timer) this.clearTimer(timer);
    this.timers.delete(hostId);
  }
}
