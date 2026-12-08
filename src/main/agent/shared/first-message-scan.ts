import { SESSION_ID_CAPTURE_CEILING_MS } from '../../pty/lifecycle/session-id-manager';

/**
 * The pace of a folder scan that waits for a session's first message. Some CLIs make their session
 * file only at the first message (Kimi Code, Codex), and a Command Terminal has no opening prompt, so
 * the file appears whenever its user first types. A scan with a fixed span stopped before that and
 * the id was never captured (Sentry DESKTOP-6Z on Kimi, DESKTOP-36 on Codex).
 *
 * Once a second for the first 90 s, which a prompt typed at once lands in, then every 5 s, with the
 * last read one second inside `SESSION_ID_CAPTURE_CEILING_MS`, past which the manager reports the
 * session as never captured. The manager's `shouldContinue` stays true for as long as the row exists
 * with no id and its PTY runs, so without the last read a terminal left open all day would poll all
 * day. The last read lands before the manager's ceiling timer, so a first message sent up to a second
 * before the ceiling is still captured, and the report built at the ceiling reads `fs_scan=empty`,
 * not `pending`.
 */
const SCAN_LAST_READ_MS = SESSION_ID_CAPTURE_CEILING_MS - 1_000;
const FAST_POLL_SPAN_MS = 90_000;
const FAST_POLL_INTERVAL_MS = 1_000;
const SLOW_POLL_INTERVAL_MS = 5_000;

/** How long to wait before the next read, or null when the last read is done. */
export function nextFirstMessageScanDelayMs(spawnedAtMs: number, nowMs: number = Date.now()): number | null {
  const elapsedMs = nowMs - spawnedAtMs;
  const untilLastReadMs = SCAN_LAST_READ_MS - elapsedMs;
  if (untilLastReadMs <= 0) return null;
  const pollIntervalMs = elapsedMs < FAST_POLL_SPAN_MS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
  return Math.min(pollIntervalMs, untilLastReadMs);
}
