import type { SessionManager } from './session-manager';
import type { SubmissionVerifier } from '../../shared/types';
import { drawsNothing, waitForOutputSettle, type OutputSettleResult } from './output-settle';
import { automatedKeysHoldReason, waitForAutomatedKeysClearance, waitUntilAutomatedKeysClear } from './automated-keys-guard';
import { isSlashCommand } from './slash-command';

/**
 * PasteEngine: deterministic paste-and-submit for TUI agents. Private
 * implementation detail of `TerminalSubmit.submitContent` - external
 * callers should never reach into this module directly. The browser pane
 * goes through `terminalSubmit.submitContent`, which forwards to
 * `pasteAndSubmit` here.
 *
 * Algorithm:
 *   1. drain pending writeQueue bytes
 *   2. chunked writeRaw of `\e[200~payload\e[201~` (1KB chunks with
 *      setImmediate yields - keeps ConPTY's child-side reads atomic)
 *   3. wait for output-settle (data + 250ms idle, capped per-byte,
 *      floored at MIN_GAP_MS for React's commit cycle). For a long paste to
 *      an agent that declares how it shows one (`longPasteShownAs`), the
 *      data is that text, and the cap doubles
 *   4. queue write of `\r` + drain (queue path matches what real user
 *      keystrokes take; writeRaw misroutes Enter on Claude Code)
 *   5. wait for submission evidence. The optional `SubmissionVerifier`
 *      callback (supplied via `PasteOptions.verifier`) races in parallel
 *      with an `'activity'` non-idle backstop and a post-`\r` data path
 *      (50-byte cursor-blip floor). The first signal to resolve wins; a
 *      verifier returning false does NOT short-circuit the others. Retry
 *      `\r` once on timeout, hard-error if both windows time out. The first
 *      window drops the data path on an idle session whose agent reports
 *      every turn (`SessionManager.expectsTurnAfterSubmit`), unless the
 *      paste is a slash command.
 *
 * Enter must be a separate write: per Ink source, bracketed paste content
 * goes to `usePaste` (not `useInput`), and if `\r` arrives in the same
 * kernel read as `\e[201~` the submit handler can read stale closure
 * state. The settle wait + floor guarantees React commits before Enter.
 *
 * The engine observes PTY output via the UNCONDITIONAL `'data-tap'` event,
 * not the renderer-gated `'data'` event, so settle (step 3), evidence
 * (step 5), and the bracketed-paste-mode monitor all work identically for
 * focused and background sessions. This matters because two real callers
 * routinely target sessions no renderer is subscribed to - MCP
 * session-send (agent-to-agent messages) and the mobile bridge (a phone
 * message while the desktop shows another view). Under the old `'data'`
 * subscription those callers silently degraded to the wall-clock cap with
 * no early settle, and the paste-mode modal guard never fired for them at
 * all (found by the 2026-08-28 fidelity audit; output-settle.ts's header
 * warns about exactly this trap). For a focused session `'data-tap'` and
 * `'data'` are emitted back-to-back in the same synchronous fan-out for
 * the same bytes, so focused-caller timing is unchanged.
 */

export interface PasteOptions {
  /** Wrap content in `\e[200~ ... \e[201~`. Default true. */
  bracketed?: boolean;
  /** Hard timeout for the entire pasteAndSubmit operation. Default 15000ms, longer for a large packet. */
  timeoutMs?: number;
  /** Caller-driven cancellation. */
  signal?: AbortSignal;
  /** Diagnostic label for the `[paste-engine]` log lines. */
  source?: string;
  /** Optional verifier callback that confirms the pasted prompt was accepted.
   *  Looked up by the caller from `adapter.getSubmissionVerifier('paste')` and
   *  forwarded here. When omitted, only the legacy 'activity' + any-data
   *  fallback paths are active. */
  verifier?: SubmissionVerifier;
  /** When false, the "any data byte resolves evidence" fallback is
   *  disabled - useful in unit tests that want to assert a specific
   *  evidence path fired in isolation. Default true. */
  allowAnyDataFallback?: boolean;
  /** Whether to press Enter again if no submission evidence arrives. Default true. */
  retryEnter?: boolean;
  /**
   * True for a paste Kangentic sends on its own (a column message, a held
   * message, an agent's message to another), never one a person sent from
   * the phone, dictation or the Browser pane. Such a paste waits, before it
   * writes and again before each Enter, until the session can take automated
   * keys (`automated-keys-guard.ts`): no permission prompt, and no tool call
   * with no end. The wait comes before the paste's own timeout starts and is
   * bounded by `signal`.
   */
  automated?: boolean;
  /**
   * A bound on an automated paste's wait before it writes; past it the paste
   * throws `held`. Omitted, that wait has no bound but `signal`, so a message
   * is held behind a long tool call rather than dropped. A caller whose own
   * request waits on the paste passes one: an agent's `now` send checks the
   * target first, and a tool call that opens after that check should fail the
   * send, not hold the sender's turn for as long as the tool runs.
   */
  clearanceTimeoutMs?: number;
  /**
   * Packets pasted ahead of the text, each written as its own packet with no
   * settle between them, the way a file drop pastes one path per packet
   * (`dropPastePackets`). The settle and the Enter come once, after the text.
   * With leading packets an empty text writes no packet of its own, so the
   * Enter submits the packets alone.
   */
  leadingPackets?: readonly string[];
  /**
   * Called once the first Enter is in the agent's input, before the wait for proof it
   * submitted, which can run for seconds. A caller that times the agent's work against
   * the paste (`artifact-answer-turns.ts`) needs this moment, not the resolve.
   */
  onEntered?: () => void;
  /**
   * The text is a slash command a person sent. Its ids are not kept out of the session-id scan,
   * because `/resume <id>` names the conversation they go to (`SessionManager.noteSentText`).
   */
  personCommand?: boolean;
}

/** What `paste` takes: the options that apply to a paste with no Enter. */
export type PasteOnlyOptions = Pick<PasteOptions, 'bracketed' | 'signal' | 'source' | 'timeoutMs'>;

export interface PasteEngine {
  pasteAndSubmit(sessionId: string, text: string, options?: PasteOptions): Promise<void>;
  /**
   * Paste each packet into the session's input and stop: no Enter, the way a
   * file drop lands in the prompt for the person to send. Each packet is
   * written as its own packet, back to back, and the settle runs once after
   * the last, so a caller's next write lands after the agent took them.
   */
  paste(sessionId: string, packets: readonly string[], options?: PasteOnlyOptions): Promise<void>;
}

/** How many bytes a submit window saw after its Enter, as a bucket. Never a count. */
export type PasteOutputBucket = '0' | '1-9' | '10-49' | '50+';

export function pasteOutputBucket(bytes: number): PasteOutputBucket {
  if (bytes <= 0) return '0';
  if (bytes < 10) return '1-9';
  if (bytes < POST_ENTER_DATA_FLOOR_BYTES) return '10-49';
  return '50+';
}

/**
 * What the engine saw when a paste showed no sign of a submit. Short enums
 * only: Sentry reads them as tags (`pasteFactsOf` in `analytics/handled-report.ts`).
 */
export interface PasteFailureFacts {
  /** `paste-mode-off`: the agent turned bracketed paste off, so Enter was not pressed again. */
  reason: 'paste-mode-off' | 'no-signal';
  /** Whether the first window took output after the Enter as proof of a submit. */
  firstWindowTakesData: boolean;
  /** Whether the retry Enter ran. */
  retried: boolean;
  /** Whether the agent had bracketed paste mode off. */
  pasteModeOff: boolean;
  /** Whether the settle after the paste saw any output. */
  settleOutput: boolean;
  firstWindowBytes: PasteOutputBucket;
  /** Absent when no retry ran. */
  retryWindowBytes?: PasteOutputBucket;
}

/**
 * Where an automated paste was held: before the write, before the first Enter
 * (the text is in the prompt), or before the retry Enter (the first Enter was
 * pressed too).
 */
export type PasteHeldStage = 'writing' | 'enter' | 'retry-enter';

/** Each held stage as the engine's own diagnostic names it. */
const HELD_STAGE_LABELS: Record<PasteHeldStage, string> = {
  writing: 'writing',
  enter: 'Enter',
  'retry-enter': 'the retry Enter',
};

export class PasteSubmitError extends Error {
  /** `held`: the session could not take the keys. An automated paste waits for it first (`PasteOptions.automated`); a person's is held only by an exit after the paste. */
  readonly code: 'aborted' | 'timeout' | 'no-submission-evidence' | 'held';
  /** Set on a `no-submission-evidence` throw. */
  readonly facts?: PasteFailureFacts;
  /**
   * Set on a `held` throw: why the session could not take the keys, as a
   * lower-case clause with no closing period (`pasteFailureDetail` puts it
   * inside a sentence).
   */
  readonly heldReason?: string;
  /** Set on a `held` throw. */
  readonly heldStage?: PasteHeldStage;
  /**
   * Set on an `aborted` throw that came before the first byte of the paste
   * was written, so nothing of the message reached the agent.
   */
  readonly beforeWrite?: true;
  constructor(
    code: PasteSubmitError['code'],
    message: string,
    details: { facts?: PasteFailureFacts; heldReason?: string; heldStage?: PasteHeldStage; beforeWrite?: true } = {},
  ) {
    super(message);
    this.name = 'PasteSubmitError';
    this.code = code;
    if (details.facts) this.facts = details.facts;
    if (details.heldReason) this.heldReason = details.heldReason;
    if (details.heldStage) this.heldStage = details.heldStage;
    if (details.beforeWrite) this.beforeWrite = details.beforeWrite;
  }
}

/**
 * The run log's and the toast's sentence for a paste that failed. It says what
 * the engine saw, never what to try, and names nothing internal. `message`
 * stays the engine's own diagnostic, for the main log.
 */
export function pasteFailureDetail(error: Pick<PasteSubmitError, 'code' | 'facts' | 'heldReason' | 'heldStage'>): string {
  switch (error.code) {
    case 'no-submission-evidence':
      return error.facts?.reason === 'paste-mode-off'
        ? 'The message was pasted while the agent had a prompt or dialog open, so Enter was not pressed again.'
        : 'The message was pasted, but the agent showed no sign of taking it.';
    case 'timeout':
      // The timer can fire before the write as well as after it.
      return 'The paste did not finish in time.';
    case 'held': {
      const reason = error.heldReason ?? 'the session could not take keys';
      // Held before an Enter, the text is already in the prompt.
      switch (error.heldStage) {
        case 'enter':
          return `The message was pasted, but Enter was not pressed: ${reason}.`;
        case 'retry-enter':
          return `The message was pasted and Enter was pressed, but the agent showed no sign of taking it and Enter was not pressed again: ${reason}.`;
        default:
          return `The message was not pasted: ${reason}.`;
      }
    }
    case 'aborted':
      // The stop can land before the write as well as after it.
      return 'The paste was stopped before it finished.';
  }
}

/**
 * The plain sentence for a `PasteSubmitError`, else undefined. The error
 * itself only: a wrapper (a refusal on an abort) carries its own reason.
 */
export function userFacingDetailOf(error: unknown): string | undefined {
  return error instanceof PasteSubmitError ? pasteFailureDetail(error) : undefined;
}

/** The `heldReason` of a paste its session's exit stopped. */
export const SESSION_EXITED_REASON = 'the session exited';

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
/** TUI broadcasts these sequences to enable/disable bracketed-paste mode.
 *  When mode is OFF, our paste packet bytes are interpreted as raw input
 *  (one character at a time), which can confirm permission prompts or
 *  type into search fields. We track these in output so we can refuse the
 *  retry path and surface a clear error instead. */
const BRACKETED_PASTE_MODE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_MODE_OFF = '\x1b[?2004l';
/** Conservative: small enough that Windows ConPTY's child-side ReadFile
 *  reliably returns the whole chunk in one read. */
const PASTE_CHUNK_SIZE = 1024;
/** Quiet window after first data byte. 250ms covers slow renders / bigger
 *  React trees without noticeably delaying the happy path. */
export const OUTPUT_SETTLE_IDLE_MS = 250;
/** React commit floor: total paste-to-Enter wait is never below this,
 *  regardless of how fast output settles. Prevents the usePaste/useInput
 *  batching race when the TUI emits its redraw faster than React commits.
 *  Sized after a regression that combined two causes: an insufficient
 *  500ms floor AND \r going through writeRaw (bypassing the queue) instead
 *  of sessionManager.write. Switching \r to the queue path was the primary
 *  fix; this larger floor is defensive headroom. Don't shrink this without
 *  also revisiting the queue routing decision below. */
export const MIN_GAP_MS = 1000;
/** Floor for the cap; the per-byte multiplier extends this for large payloads. */
export const SETTLE_CAP_MIN_MS = 1000;
export const SETTLE_CAP_PER_BYTE_MS = 0.5;
/** How long to wait after \r for proof the agent moved (activity event or
 *  output bytes). Tuned so a busy session has time to transition to
 *  'thinking' but a stuck \r is caught quickly enough to retry. */
export const EVIDENCE_FIRST_WAIT_MS = 3000;
/** Shorter retry window: if the first \r got swallowed, the second one
 *  should be processed faster (no paste-commit race). */
export const EVIDENCE_RETRY_WAIT_MS = 2000;
/* Worst-case end-to-end budget = MIN_GAP_MS + settleLimitMs + EVIDENCE_FIRST_WAIT_MS
 * + EVIDENCE_RETRY_WAIT_MS ~= 7s for a small payload, more for large pastes
 * (the settle scales with packet length). `timeoutMs` defaults to the larger of
 * DEFAULT_PASTE_TIMEOUT_MS and settleLimitMs + PASTE_TIMEOUT_MARGIN_MS, which keeps it
 * comfortably above this sum. */
const DEFAULT_PASTE_TIMEOUT_MS = 15000;
const PASTE_TIMEOUT_MARGIN_MS = 8000;

/** The longest the settle waits for a packet's output, which scales with its length. */
function settleCapMs(packetLength: number): number {
  return Math.max(SETTLE_CAP_MIN_MS, Math.round(packetLength * SETTLE_CAP_PER_BYTE_MS) + SETTLE_CAP_MIN_MS);
}

/** The longest the settle waits for the text an agent shows for a long paste (`longPasteShownAs`). */
function settleLimitMs(packetLength: number): number {
  return 2 * settleCapMs(packetLength);
}

/** Strip CR and other C0 controls that would corrupt paste; keep \t and \n. */
export function sanitizeForPaste(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f]/g, '');
}

/**
 * Write packet in PASTE_CHUNK_SIZE chunks with event-loop yields between.
 * The yield (setImmediate, not a wall-clock delay) lets node-pty/ConPTY
 * deliver each chunk to the agent before the next arrives, preventing
 * the close marker from landing in a different child-side ReadFile call
 * than its content - Ink's parser cannot reassemble paste across reads.
 *
 * INVARIANT: callers must not enable concurrent input on the same session
 * while this is in flight. `writeRaw` bypasses the per-session FIFO write
 * queue, so any caller routing user input through `sessionManager.write`
 * during a paste-engine call can interleave bytes at the OS pipe level,
 * splitting the bracketed-paste packet. Browser pane (Send button blocks)
 * and the keystroke delivery path (which uses sessionManager.write
 * exclusively, not writeRaw) both naturally satisfy this.
 *
 * PLATFORM NOTE: on Windows ConPTY, each `pty.write` traverses an IPC
 * channel to conhost (1-5ms per write). For 100KB+ payloads (~100 chunks)
 * this can add ~500ms-1s of write latency before settle starts. Unix
 * PTYs are microseconds. Not a bug, just a latency floor users on
 * Windows may notice for very large pastes.
 */
async function writeChunked(
  sessionManager: SessionManager,
  sessionId: string,
  packet: string,
  signal: AbortSignal,
): Promise<void> {
  for (let offset = 0; offset < packet.length; offset += PASTE_CHUNK_SIZE) {
    if (signal.aborted) {
      throw new PasteSubmitError('aborted', 'paste-engine: aborted during chunked write');
    }
    const end = Math.min(offset + PASTE_CHUNK_SIZE, packet.length);
    sessionManager.writeRaw(sessionId, packet.slice(offset, end));
    if (end < packet.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

/** Each packet as written: sanitized, and wrapped in the bracketed-paste markers when `bracketed`. */
function wirePackets(packets: readonly string[], bracketed: boolean): string[] {
  return packets.map((packet) => {
    const safe = sanitizeForPaste(packet);
    return bracketed ? `${BRACKETED_PASTE_START}${safe}${BRACKETED_PASTE_END}` : safe;
  });
}

/**
 * Write each packet in turn, chunked, with no settle between them. The whole text is announced first,
 * so an id quoted in it is never read back as the session's own, unless a person's command names it.
 */
async function writePackets(
  sessionManager: SessionManager,
  sessionId: string,
  packets: readonly string[],
  signal: AbortSignal,
  personCommand = false,
): Promise<void> {
  if (!personCommand) sessionManager.noteSentText(sessionId, packets.join(''));
  for (const [index, packet] of packets.entries()) {
    // The same yield as between chunks: ten paths written in one tick would be one 2 to 3 KB burst for ConPTY.
    if (index > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (signal.aborted) throw new PasteSubmitError('aborted', 'paste-engine: aborted between packets');
    await writeChunked(sessionManager, sessionId, packet, signal);
  }
}

type SettleResult = OutputSettleResult;

/**
 * Wait for the TUI to render the paste placeholder, then honor the
 * React-commit floor before resolving. Resolves on first data + idle
 * window, or capMs fallback if data never arrives. The floor keeps
 * fast-render small payloads from racing past React's commit cycle.
 *
 * Delegates to the shared `waitForOutputSettle` primitive, observing the
 * unconditional `'data-tap'` event so an unfocused session (MCP
 * session-send, mobile bridge) settles on real output instead of riding
 * capMs. Focused-session timing is identical: `'data-tap'` and `'data'`
 * fire back-to-back in the same fan-out for the same bytes.
 */
function waitForPasteSettle(
  sessionManager: SessionManager,
  sessionId: string,
  packetLength: number,
  signal: AbortSignal,
  shownAs?: RegExp,
): Promise<SettleResult> {
  return waitForOutputSettle(sessionManager, sessionId, {
    event: 'data-tap',
    idleMs: OUTPUT_SETTLE_IDLE_MS,
    capMs: shownAs ? settleLimitMs(packetLength) : settleCapMs(packetLength),
    until: shownAs,
    floorMs: MIN_GAP_MS,
    signal,
    abortError: (stage) => {
      if (stage === 'before') return new PasteSubmitError('aborted', 'paste-engine: aborted before settle');
      if (stage === 'floor') return new PasteSubmitError('aborted', 'paste-engine: aborted during minimum-gap floor');
      return new PasteSubmitError('aborted', 'paste-engine: aborted during output settle');
    },
  });
}

/** `first-window-data`: neither window saw a turn start or proof, but the first
 *  window saw output past the floor, so the retry Enter was a no-op after a
 *  submit whose hook never came. `exited`: the session ended with no proof. */
type EvidenceResult = 'verifier' | 'activity' | 'data' | 'first-window-data' | 'exited' | 'timeout';

/**
 * Cursor-blip floor for the post-`\r` data path. After the carriage return
 * lands, the TUI typically emits a cursor-position report (~2-6 bytes) that
 * predates any actual response - resolving evidence on those bytes alone
 * produces false positives. 50 bytes empirically clears the blip without
 * blocking any real response prefix.
 */
export const POST_ENTER_DATA_FLOOR_BYTES = 50;

/**
 * Wait for proof the agent processed our `\r`. Resolves on the first
 * matching signal among:
 *
 *   1. `verifier({ type: 'paste' })` returns true (when supplied) - the
 *      strongest signal an adapter can provide. Runs in parallel with the
 *      listeners below, so a verifier returning false (or throwing) does
 *      NOT short-circuit the wait - the fallbacks remain active.
 *   2. `'activity'` non-idle transition. This is the SessionManager's own
 *      view of "agent moved on our submit"; covers Claude/Codex/Gemini/Qwen
 *      hook signals because those events drive activity transitions.
 *   3. Post-`\r` data bytes crossing POST_ENTER_DATA_FLOOR_BYTES. Disabled
 *      via `allowAnyDataFallback: false` for tests that want isolated paths.
 *
 * Resolves `'timeout'` instead of rejecting so the caller can retry, and
 * `'exited'` as soon as the session ends, since no proof can follow.
 *
 * Fresh-window: `tWriteEnter` is captured by the caller right before
 * the `\r` write. Bytes received before that timestamp do not count
 * toward the data path (stale renders from before the submit cannot
 * satisfy it). Activity transitions are inherently post-\r and not gated.
 */
function waitForSubmissionEvidence(
  sessionManager: SessionManager,
  sessionId: string,
  timeoutMs: number,
  signal: AbortSignal,
  verifier: SubmissionVerifier | undefined,
  tWriteEnter: number,
  allowAnyDataFallback: boolean,
  postEnterOutput?: { bytes: number },
): Promise<EvidenceResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new PasteSubmitError('aborted', 'paste-engine: aborted before evidence wait'));
      return;
    }

    let resolved = false;
    let postWriteBytes = 0;

    const cleanup = (): void => {
      sessionManager.off('data-tap', onData);
      sessionManager.off('activity', onActivity);
      sessionManager.off('exit', onExit);
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    };

    const finish = (result: EvidenceResult): void => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(result);
    };

    const onData = (...args: unknown[]): void => {
      if (args[0] !== sessionId) return;
      // Fresh-window: discard bytes that arrived before the \r write.
      // Compares wall-clock Date.now() values; we accept rare clock-skew
      // edge cases because the alternative (performance.now everywhere)
      // is a wider change.
      if (Date.now() < tWriteEnter) return;
      const chunk = args[1];
      // An empty repaint says the agent is alive, not that it took the Enter.
      if (drawsNothing(chunk)) return;
      if (typeof chunk === 'string') {
        postWriteBytes += chunk.length;
        if (postEnterOutput) postEnterOutput.bytes = postWriteBytes;
      }
      if (allowAnyDataFallback && postWriteBytes >= POST_ENTER_DATA_FLOOR_BYTES) {
        finish('data');
      }
    };

    const onActivity = (...args: unknown[]): void => {
      if (args[0] !== sessionId) return;
      const activity = args[1];
      // Only 'thinking' is proof the paste was acknowledged. Permission
      // transitions don't count - the paste might have triggered the
      // permission prompt itself.
      if (activity === 'thinking') finish('activity');
    };

    const onExit = (...args: unknown[]): void => {
      if (args[0] === sessionId) finish('exited');
    };

    const onAbort = (): void => {
      if (resolved) return;
      resolved = true;
      cleanup();
      reject(new PasteSubmitError('aborted', 'paste-engine: aborted during evidence wait'));
    };

    sessionManager.on('data-tap', onData);
    sessionManager.on('activity', onActivity);
    sessionManager.on('exit', onExit);
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish('timeout'), timeoutMs);

    // OR-combine: if a verifier is supplied, run it in parallel with the
    // listeners. A `true` resolution wins; a `false` resolution leaves the
    // listeners active so activity / data / timeout still decide. A throw
    // propagates and aborts the wait (caller's retry path handles it).
    if (verifier) {
      Promise.resolve(verifier({ type: 'paste' }))
        .then((confirmed) => {
          if (confirmed) finish('verifier');
        })
        .catch((caught) => {
          if (resolved) return;
          resolved = true;
          cleanup();
          reject(caught);
        });
    }
  });
}

export function createPasteEngine(sessionManager: SessionManager): PasteEngine {
  return {
    async pasteAndSubmit(sessionId, text, options = {}) {
      const start = Date.now();
      const bracketed = options.bracketed ?? true;
      const safeText = sanitizeForPaste(text);
      const leadingPackets = options.leadingPackets ?? [];
      // With leading packets an empty text adds no packet: the Enter submits them alone.
      const packets = wirePackets(
        leadingPackets.length > 0 && safeText === '' ? leadingPackets : [...leadingPackets, text],
        bracketed,
      );
      const packet = packets.join('');
      // Past about 5 KB the settle's bound and the margin pass the 15 s default.
      const totalTimeoutMs = options.timeoutMs ?? Math.max(DEFAULT_PASTE_TIMEOUT_MS, settleLimitMs(packet.length) + PASTE_TIMEOUT_MARGIN_MS);
      const source = options.source ?? 'unknown';
      const verifier = options.verifier;
      const allowAnyDataFallback = options.allowAnyDataFallback ?? true;

      const heldBefore = (stage: PasteHeldStage, reason: string): PasteSubmitError => new PasteSubmitError(
        'held',
        `paste-engine: ${source} held before ${HELD_STAGE_LABELS[stage]}: ${reason}`,
        { heldReason: reason, heldStage: stage },
      );

      /**
       * Wait until the session may take this automated paste's keys, then
       * return; throw `held` when it never could. A person's paste skips it.
       * Before the write the wait has no bound but `signal` (or the caller's
       * `clearanceTimeoutMs`): a message is held behind a long tool call,
       * never dropped. Between the write and the Enter the paste's own total
       * timeout bounds it (`timeoutMs`).
       */
      const awaitClearance = async (stage: PasteHeldStage, signal: AbortSignal | undefined, timeoutMs: number | null): Promise<void> => {
        if (!options.automated) return;
        const cleared = timeoutMs === null
          ? await waitUntilAutomatedKeysClear(sessionManager, sessionId, { signal, source })
          : await waitForAutomatedKeysClearance(sessionManager, sessionId, { signal, timeoutMs, source });
        if (cleared === 'clear') return;
        if (cleared === 'aborted') {
          throw new PasteSubmitError('aborted', `paste-engine: ${source} aborted while the session could not take keys`, {
            ...(stage === 'writing' ? { beforeWrite: true as const } : {}),
          });
        }
        throw heldBefore(stage, cleared === 'exited'
          ? SESSION_EXITED_REASON
          : (automatedKeysHoldReason(sessionManager, sessionId) ?? 'the session could not take keys in time'));
      };
      await awaitClearance('writing', options.signal, options.clearanceTimeoutMs ?? null);

      const timeoutController = new AbortController();
      const timeoutTimer = setTimeout(() => timeoutController.abort(), totalTimeoutMs);
      const { signal: linkedSignal, dispose: disposeLink } = linkSignals(
        options.signal, timeoutController.signal,
      );

      // Track bracketed-paste-mode toggles in the output stream. If the TUI
      // disables mode mid-call, a modal/permission prompt has taken focus
      // and our retry \r could confirm it. Listener lives for the whole
      // pasteAndSubmit call; the early data path may fire before we even
      // start writing the packet.
      let pasteModeOff = false;
      const monitorPasteMode = (...args: unknown[]): void => {
        if (args[0] !== sessionId) return;
        const chunk = args[1];
        if (typeof chunk !== 'string') return;
        // Compare positions of the LAST occurrence of each marker so the
        // most-recent toggle in this chunk wins. Presence-only checks would
        // misclassify chunks like "...ON...OFF..." as ON because both `if`
        // branches fire and one always overwrites the other regardless of
        // textual order.
        const offIdx = chunk.lastIndexOf(BRACKETED_PASTE_MODE_OFF);
        const onIdx = chunk.lastIndexOf(BRACKETED_PASTE_MODE_ON);
        if (offIdx === -1 && onIdx === -1) return;
        if (offIdx > onIdx) pasteModeOff = true;
        else if (onIdx > offIdx) pasteModeOff = false;
      };
      // An exit can land between two waits, and an agent turns paste mode off as
      // it exits, which would read as an open prompt.
      let sessionExited = false;
      const monitorExit = (...args: unknown[]): void => {
        if (args[0] === sessionId) sessionExited = true;
      };
      // The pty host forwards this session's raw output for the whole call:
      // the paste-mode monitor, the settle and the evidence wait all read it.
      const releaseTap = sessionManager.subscribeDataTap(sessionId);
      sessionManager.on('data-tap', monitorPasteMode);
      sessionManager.on('exit', monitorExit);

      try {
        await sessionManager.drain(sessionId);
        if (linkedSignal.aborted) throw new PasteSubmitError('aborted', 'paste-engine: aborted before write', { beforeWrite: true });

        const writeStart = Date.now();
        await writePackets(sessionManager, sessionId, packets, linkedSignal, options.personCommand);
        const writeMs = Date.now() - writeStart;

        const settleStart = Date.now();
        const settle = await waitForPasteSettle(sessionManager, sessionId, packet.length, linkedSignal, sessionManager.pasteShownAs(sessionId, safeText.length));
        const settleMs = Date.now() - settleStart;
        if (sessionExited) throw heldBefore('enter', SESSION_EXITED_REASON);

        // Send \r through the queue (not writeRaw). The queue's setImmediate-
        // paced drain ships \r in a distinct event-loop tick, which matches
        // the path real user keystrokes take. writeRaw skips the queue and
        // empirically lands \r in a way Claude Code's TUI accepts as input
        // but does not submit (paste content commits, but the Enter handler
        // sees stale state). Routing through the queue + draining gives
        // ConPTY a clean separation between the close marker and \r.
        await awaitClearance('enter', linkedSignal, totalTimeoutMs);
        if (sessionExited) throw heldBefore('enter', SESSION_EXITED_REASON);
        const tWriteEnter = Date.now();
        sessionManager.write(sessionId, '\r');
        await sessionManager.drain(sessionId);
        options.onEntered?.();

        // Wait for proof the agent moved. If the first \r got swallowed
        // (TUI in a transition state, autocomplete, etc.), retry once -
        // a stray \r outside paste content with empty input is a TUI no-op,
        // so retrying is safe even when the original DID submit and we
        // simply missed the evidence. Two timeouts -> hard failure with a
        // descriptive code so the renderer can prompt the user.
        //
        // On an idle session whose agent reports every turn, output is not
        // proof: the agent can repaint the paste itself after the Enter, and
        // the first window then took that for a submit and left the text
        // sitting in the prompt. There the first window waits for the turn
        // itself. A session mid-turn keeps the data path, because a message
        // queued behind a running turn starts no turn of its own, and so does
        // the retry window, so a hook that lands late costs a no-op Enter
        // rather than a false failure. A slash command keeps it as well: a CLI
        // can run one itself and start no turn, and the Enter it took would
        // leave the retry window nothing to read but an empty prompt.
        const evidenceStart = Date.now();
        const firstWindowTakesData = allowAnyDataFallback
          && (isSlashCommand(safeText) || !sessionManager.expectsTurnAfterSubmit(sessionId));
        const firstWindowOutput = { bytes: 0 };
        const retryWindowOutput = { bytes: 0 };
        let evidenceResult: EvidenceResult = sessionExited ? 'exited' : await waitForSubmissionEvidence(
          sessionManager, sessionId, EVIDENCE_FIRST_WAIT_MS, linkedSignal,
          verifier, tWriteEnter, firstWindowTakesData, firstWindowOutput,
        );
        let retried = false;
        /** What both no-evidence throws report, read at the throw. */
        const firstWindowFacts = (): Omit<PasteFailureFacts, 'reason' | 'retried' | 'retryWindowBytes'> => ({
          firstWindowTakesData,
          pasteModeOff,
          settleOutput: settle.observedOutput,
          firstWindowBytes: pasteOutputBucket(firstWindowOutput.bytes),
        });
        if (evidenceResult === 'timeout' && options.retryEnter !== false) {
          if (pasteModeOff) {
            // TUI disabled bracketed paste mode during our call (modal,
            // permission prompt, etc.). Retrying \r could confirm the
            // modal as a destructive action. Bail out instead.
            throw new PasteSubmitError(
              'no-submission-evidence',
              `paste-engine: ${source} sent paste but agent disabled bracketed-paste mode (modal/prompt focused). Skipped retry to avoid confirming a destructive action.`,
              { facts: { reason: 'paste-mode-off', retried: false, ...firstWindowFacts() } },
            );
          }
          await awaitClearance('retry-enter', linkedSignal, totalTimeoutMs);
          if (sessionExited) throw heldBefore('retry-enter', SESSION_EXITED_REASON);
          retried = true;
          const tRetryEnter = Date.now();
          sessionManager.write(sessionId, '\r');
          await sessionManager.drain(sessionId);
          evidenceResult = await waitForSubmissionEvidence(
            sessionManager, sessionId, EVIDENCE_RETRY_WAIT_MS, linkedSignal,
            verifier, tRetryEnter, allowAnyDataFallback, retryWindowOutput,
          );
          // The first window's output still counts once the retry has gone. A
          // hooks session whose hooks never fire answers a submit with output
          // and no turn, and a reply that ended inside the first window leaves
          // the retry's no-op Enter nothing to show. A repaint still got its
          // retry Enter, which is what the first window waited for.
          if (
            (evidenceResult === 'timeout' || evidenceResult === 'exited')
            && allowAnyDataFallback
            && firstWindowOutput.bytes >= POST_ENTER_DATA_FLOOR_BYTES
          ) {
            evidenceResult = 'first-window-data';
          }
        }
        // An exit in the first window stops here before any retry, so nothing more
        // was pressed. Output before it is no proof of a submit: an agent prints as it exits.
        if (evidenceResult === 'exited') throw heldBefore('retry-enter', SESSION_EXITED_REASON);
        const evidenceMs = Date.now() - evidenceStart;

        if (evidenceResult === 'timeout') {
          throw new PasteSubmitError(
            'no-submission-evidence',
            `paste-engine: ${source} sent paste + \\r${retried ? ' (1 retry)' : ''} but agent emitted no signal in ${evidenceMs}ms`,
            {
              facts: {
                reason: 'no-signal',
                retried,
                ...firstWindowFacts(),
                ...(retried ? { retryWindowBytes: pasteOutputBucket(retryWindowOutput.bytes) } : {}),
              },
            },
          );
        }

        const totalMs = Date.now() - start;
        console.log(
          `[paste-engine] ${source}: ${packet.length}b in ${Math.ceil(packet.length / PASTE_CHUNK_SIZE)} chunks (${writeMs}ms) + settle ${settleMs}ms (${settle.reason}, output=${settle.observedOutput}) + evidence=${evidenceResult}${retried ? ' (after 1 retry)' : ''} ${evidenceMs}ms = ${totalMs}ms total`,
        );
      } catch (caughtError) {
        if (timeoutController.signal.aborted && !options.signal?.aborted) {
          throw new PasteSubmitError('timeout', `paste-engine: ${source} exceeded ${totalTimeoutMs}ms`);
        }
        throw caughtError;
      } finally {
        sessionManager.off('data-tap', monitorPasteMode);
        sessionManager.off('exit', monitorExit);
        releaseTap();
        clearTimeout(timeoutTimer);
        disposeLink();
      }
    },

    async paste(sessionId, rawPackets, options = {}) {
      if (rawPackets.length === 0) return;
      const start = Date.now();
      const packets = wirePackets(rawPackets, options.bracketed ?? true);
      const totalLength = packets.reduce((total, packet) => total + packet.length, 0);
      const totalTimeoutMs = options.timeoutMs ?? Math.max(DEFAULT_PASTE_TIMEOUT_MS, settleLimitMs(totalLength) + PASTE_TIMEOUT_MARGIN_MS);
      const source = options.source ?? 'unknown';
      const timeoutController = new AbortController();
      const timeoutTimer = setTimeout(() => timeoutController.abort(), totalTimeoutMs);
      const { signal: linkedSignal, dispose: disposeLink } = linkSignals(options.signal, timeoutController.signal);
      const releaseTap = sessionManager.subscribeDataTap(sessionId);
      try {
        await sessionManager.drain(sessionId);
        if (linkedSignal.aborted) throw new PasteSubmitError('aborted', 'paste-engine: aborted before write');
        await writePackets(sessionManager, sessionId, packets, linkedSignal);
        const settle = await waitForPasteSettle(sessionManager, sessionId, totalLength, linkedSignal);
        console.log(
          `[paste-engine] ${source}: pasted ${packets.length} packet(s), ${totalLength}b, no Enter + settle (${settle.reason}, output=${settle.observedOutput}) = ${Date.now() - start}ms total`,
        );
      } catch (caughtError) {
        if (timeoutController.signal.aborted && !options.signal?.aborted) {
          throw new PasteSubmitError('timeout', `paste-engine: ${source} exceeded ${totalTimeoutMs}ms`);
        }
        throw caughtError;
      } finally {
        releaseTap();
        clearTimeout(timeoutTimer);
        disposeLink();
      }
    },
  };
}

/** Compose two AbortSignals into one that aborts when either input does.
 *  Returns a `dispose` callback the caller MUST invoke in `finally` so the
 *  abort listeners are removed from `options.signal` on the success path.
 *  Without this, every `pasteAndSubmit` call leaks one listener on a
 *  long-lived caller-supplied signal. */
function linkSignals(
  a: AbortSignal | undefined,
  b: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  if (!a) return { signal: b, dispose: () => undefined };
  if (a.aborted) return { signal: a, dispose: () => undefined };
  const controller = new AbortController();
  const propagate = (): void => controller.abort();
  a.addEventListener('abort', propagate);
  b.addEventListener('abort', propagate);
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener('abort', propagate);
      b.removeEventListener('abort', propagate);
    },
  };
}
