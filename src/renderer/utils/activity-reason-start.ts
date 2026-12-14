import { useEffect, useMemo, useState } from 'react';
import type { ActivityReason } from '../../shared/types';
import { sharedModuleState } from '../stores/hmr-store-pin';

/**
 * When did a session's specific working reason start?
 *
 * The Activity column reads "Thinking" while an agent works, and names a tool,
 * subagents or background shells only once that has lasted
 * `REASON_SETTLE_MS`. A burst of short tool calls would otherwise flicker
 * through a different word every second. The engine reports no start time for a
 * reason, so the stores note the moment each one arrives (`noteReasonStart`,
 * called where the session and monitor stores take an activity push), keyed by
 * session, and a cell only reads the record (`peekReasonStart`).
 *
 * A reason's signature is its kind and its tool name. A count changing (a third
 * tool in flight, a deeper subagent) does not restart it, so a settled line
 * stays settled while the agent keeps at the same thing.
 *
 * Each window keeps its own record, so a window opened mid-tool reads
 * "Thinking" for up to the settle time before it names the tool.
 */

export const REASON_SETTLE_MS = 10_000;

/** The kind and tool a specific working reason is, or null for one that names nothing. */
export function reasonSignature(reason: ActivityReason | null | undefined): string | null {
  if (!reason) return null;
  switch (reason.kind) {
    case 'tool':
      return `tool:${reason.currentTool ?? ''}`;
    case 'subagent':
    case 'background-shell':
      return reason.kind;
    default:
      return null;
  }
}

interface ReasonStart {
  signature: string;
  startedAt: number;
}

// One Map for every evaluation of this module. A pinned store keeps the actions
// it was built with across a Fast Refresh, so its `noteReasonStart` would write
// an old Map while the re-evaluated cells read a new one and never settle.
const reasonStarts = sharedModuleState(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'reasonStartModuleState',
  () => ({ starts: new Map<string, ReasonStart>() }),
).starts;

/**
 * Note a session's reason as it arrives: the moment its current specific reason
 * was first seen, recording `now` when it is new. Null when the reason names
 * nothing specific, which also forgets the session's record.
 */
export function noteReasonStart(sessionId: string, reason: ActivityReason | null | undefined, now: number): number | null {
  const signature = reasonSignature(reason);
  if (signature === null) {
    reasonStarts.delete(sessionId);
    return null;
  }
  const existing = reasonStarts.get(sessionId);
  if (existing && existing.signature === signature) return existing.startedAt;
  reasonStarts.set(sessionId, { signature, startedAt: now });
  return now;
}

/** The recorded start of this session's reason, or null when none matches it. Reads only. */
export function peekReasonStart(sessionId: string, reason: ActivityReason | null | undefined): number | null {
  const signature = reasonSignature(reason);
  if (signature === null) return null;
  const existing = reasonStarts.get(sessionId);
  return existing && existing.signature === signature ? existing.startedAt : null;
}

/** Forget the records of sessions that are gone, so the record cannot outgrow the live set. */
export function forgetReasonStarts(sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) reasonStarts.delete(sessionId);
}

/** Test seam: forget every record. */
export function resetReasonStarts(): void {
  reasonStarts.clear();
}

/**
 * Which of these reason starts have lasted the settle time. Each start that has
 * not yet gets one timer, so the caller re-renders once as it crosses.
 */
export function useSettledReasonStarts(startTimes: readonly number[]): ReadonlySet<number> {
  const [settled, setSettled] = useState<ReadonlySet<number>>(() => new Set());
  const key = [...new Set(startTimes)].sort((left, right) => left - right).join(',');
  useEffect(() => {
    if (key === '') return undefined;
    const current = Date.now();
    const timers = key.split(',').map(Number).map((startedAt) => setTimeout(() => {
      setSettled((previous) => (previous.has(startedAt) ? previous : new Set(previous).add(startedAt)));
    }, Math.max(0, startedAt + REASON_SETTLE_MS - current)));
    return () => timers.forEach(clearTimeout);
  }, [key]);
  return settled;
}

/** One cell's reason start, and whether it has lasted the settle time. */
export function useReasonStart(sessionId: string | null, reason: ActivityReason | null | undefined): {
  startedAt: number | null;
  settled: boolean;
} {
  const startedAt = sessionId === null ? null : peekReasonStart(sessionId, reason);
  const starts = useMemo(() => (startedAt === null ? [] : [startedAt]), [startedAt]);
  const settledStarts = useSettledReasonStarts(starts);
  return { startedAt, settled: startedAt !== null && settledStarts.has(startedAt) };
}
