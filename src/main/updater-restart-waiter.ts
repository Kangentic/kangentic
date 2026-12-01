/**
 * When an update may restart the app: the wait behind Restart to update while
 * agents work (task #1264, decision 4A), and the idle gate Automatic updates
 * restarts on by itself (decision 9A).
 *
 * Kept free of `electron` and `electron-updater`, so the unit tier drives it with
 * a fake session manager and fake timers.
 */

import { quickSafePoint, type SafePointReader } from './pty/agent-safe-point';
import type { UpdatePhase } from '../shared/types';

/** What the count reads from main's session manager. */
export type WorkingAgentReader = SafePointReader & {
  localRunningSessionIds(): string[];
};

/**
 * Agents on this computer that a restart would cut off: every running local
 * session not at a safe point (a turn in flight, a tool or prompt open, a
 * background shell or subagent alive, a draft typed), plus each agent still
 * starting. An SSH host's sessions are left out, since a quit leaves them running.
 */
export function countWorkingLocalAgents(reader: WorkingAgentReader, startsInFlight: number): number {
  let working = startsInFlight;
  const activity = reader.getActivityCache();
  for (const sessionId of reader.localRunningSessionIds()) {
    // A session the activity engine has never reported on is not counted:
    // quickSafePoint reads it as mid-turn, and one such session would hold the
    // restart until Cancel and keep Automatic updates from ever firing. A start
    // that has not reached its agent yet is counted through startsInFlight.
    if (activity[sessionId] === undefined) continue;
    if (quickSafePoint(reader, sessionId) !== 'idle') working += 1;
  }
  return working;
}

/**
 * The session manager's events after which the count can change: `activity`
 * and `turn-ended` for a turn, `session-changed` for a status, and `exit` and
 * `session-removed` because a crash or a removal mid-turn leaves no idle edge
 * behind. Close to the SSH host program update's `SAFE_POINT_EVENTS`
 * (remote-hosting.ts), which also hears `event` and not `exit`. Not every change
 * emits one of these (a draft deleted, a start aborted), so the waiter also
 * looks again every `RESTART_RECOUNT_MS` while an agent still counts.
 */
export const AGENT_ACTIVITY_EVENTS = ['activity', 'turn-ended', 'session-changed', 'exit', 'session-removed'] as const;

export interface AgentActivityEmitter {
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

/** Call `onChange` after any of `AGENT_ACTIVITY_EVENTS`. Returns the detach. */
export function subscribeToAgentActivity(emitter: AgentActivityEmitter, onChange: () => void): () => void {
  for (const event of AGENT_ACTIVITY_EVENTS) emitter.on(event, onChange);
  return () => {
    for (const event of AGENT_ACTIVITY_EVENTS) emitter.off(event, onChange);
  };
}

/** How the waiter reads and follows the working agents. */
export interface AgentActivitySource {
  countWorking(): number;
  /** Call `onChange` whenever the count may have changed. Returns the detach. */
  subscribe(onChange: () => void): () => void;
}

/**
 * How long the count must stay at zero before the restart. A turn's end and the
 * next turn's start (a queued column message, a workflow's next step) can land
 * a moment apart, and a restart in that gap would cut the new turn off.
 */
export const RESTART_SETTLE_MS = 3000;

/**
 * How often the waiter counts again while an agent still counts, for the changes
 * no session event announces: a start aborted before its PTY, a start whose
 * progress entry expired, a draft deleted, a background shell ending.
 */
export const RESTART_RECOUNT_MS = 5000;

export interface RestartWaiterOptions {
  agents: AgentActivitySource;
  /** The count changed while waiting: how many agents still work (never 0). */
  onWorkingCount(count: number): void;
  /** Every agent stayed idle through the settle: restart now. */
  onAllIdle(): void;
  settleMs?: number;
  recountMs?: number;
}

/**
 * Restart once no agent works. `start()` follows the count and calls `onAllIdle`
 * once it has held at zero for the settle; `cancel()` stops following. Bursts of
 * session events are coalesced into one recount per turn of the event loop.
 */
export class RestartWaiter {
  private detach: (() => void) | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private recountTimer: ReturnType<typeof setTimeout> | null = null;
  private recountQueued = false;
  private lastCount: number | null = null;
  private readonly settleMs: number;
  private readonly recountMs: number;

  constructor(private readonly options: RestartWaiterOptions) {
    this.settleMs = options.settleMs ?? RESTART_SETTLE_MS;
    this.recountMs = options.recountMs ?? RESTART_RECOUNT_MS;
  }

  get isWaiting(): boolean {
    return this.detach !== null;
  }

  start(): void {
    if (this.detach) return;
    this.lastCount = null;
    this.detach = this.options.agents.subscribe(() => this.queueRecount());
    this.recount();
  }

  cancel(): void {
    this.detach?.();
    this.detach = null;
    this.clearSettle();
    this.clearRecountTimer();
    this.recountQueued = false;
  }

  private queueRecount(): void {
    if (this.recountQueued || !this.detach) return;
    this.recountQueued = true;
    setImmediate(() => {
      this.recountQueued = false;
      if (this.detach) this.recount();
    });
  }

  private recount(): void {
    const count = this.options.agents.countWorking();
    // Zero is not reported: the page would read "0 agents are still working"
    // through the settle, and the restart follows it.
    if (count !== this.lastCount && count > 0) this.options.onWorkingCount(count);
    this.lastCount = count;
    if (count > 0) {
      this.clearSettle();
      this.armRecountTimer();
      return;
    }
    this.clearRecountTimer();
    if (this.settleTimer) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.detach) return;
      if (this.options.agents.countWorking() > 0) {
        this.recount();
        return;
      }
      this.cancel();
      this.options.onAllIdle();
    }, this.settleMs);
  }

  private clearSettle(): void {
    if (!this.settleTimer) return;
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  private armRecountTimer(): void {
    if (this.recountTimer) return;
    this.recountTimer = setTimeout(() => {
      this.recountTimer = null;
      this.queueRecount();
    }, this.recountMs);
  }

  private clearRecountTimer(): void {
    if (!this.recountTimer) return;
    clearTimeout(this.recountTimer);
    this.recountTimer = null;
  }
}

/** How long the computer must have had no input before Automatic updates restarts. */
export const AUTO_RESTART_IDLE_SECONDS = 15 * 60;

/** How often Automatic updates looks again while an update waits. */
export const AUTO_RESTART_POLL_MS = 60_000;

export interface AutoRestartInputs {
  phase: UpdatePhase;
  autoUpdateEnabled: boolean;
  passwordRequired: boolean;
  /** `powerMonitor.getSystemIdleTime()`: seconds since the last keyboard or mouse input anywhere. */
  systemIdleSeconds: number;
  workingAgents: number;
}

/**
 * Whether Automatic updates restarts into the downloaded update now: it is on,
 * an update is ready, the install asks for no password, nobody has touched the
 * computer for 15 minutes, and no agent works.
 */
export function shouldAutoRestart(inputs: AutoRestartInputs): boolean {
  return inputs.autoUpdateEnabled
    && inputs.phase === 'ready'
    && !inputs.passwordRequired
    && inputs.systemIdleSeconds >= AUTO_RESTART_IDLE_SECONDS
    && inputs.workingAgents === 0;
}
