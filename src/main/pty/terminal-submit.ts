import type { SessionManager } from './session-manager';
import { SESSION_EXITED_REASON, type PasteEngine, type PasteOnlyOptions, type PasteOptions } from './paste-engine';
import { sanitizeForPty } from '../shared/paths';
import { EventType, IdleReason, PromptReason, type SessionEvent } from '../../shared/types';
import { waitForOutputSettle } from './output-settle';
import { isSlashCommand } from './slash-command';
import { waitUntilAutomatedKeysClear } from './automated-keys-guard';
import { sessionManagerReporter } from './session-manager-report';

/**
 * Re-export the PasteEngine error class so callers (`browser.ts`) can catch
 * specific submission failures without reaching into `pty/paste-engine.ts`
 * directly. PasteEngine is an implementation detail of TerminalSubmit; this
 * is the only public symbol it exposes.
 */
export { PasteSubmitError } from './paste-engine';

/**
 * How strongly a single command's delivery can be confirmed.
 *
 * - `command-match` the adapter emitted this itself (`/effort xhigh`), so the
 *   transcript must contain a discrete invocation with exactly these args.
 *   Rejecting a combined-args entry is the point: that is how a swallowed
 *   Enter is detected.
 * - `submitted` a user-supplied auto_command. We cannot require it to parse
 *   as a registered slash command (it may be plain prose, or an unregistered
 *   `/foo`), only that EXACTLY this text became a user turn. Strictly weaker
 *   than `command-match`, so it is always available.
 * - `none` this adapter exposes no transcript verifier. Delivery ends
 *   `unconfirmed`; it is never reported as confirmed.
 *
 * This replaces the old `verifiedPrefixLength`, which could only express one
 * semantic for a whole burst and therefore had to leave the user's
 * auto_command unverified entirely.
 */
export type InjectionVerifyMode = 'command-match' | 'submitted' | 'none';

/** One command plus how its delivery may be confirmed. */
export interface InjectionCommand {
  text: string;
  verify: InjectionVerifyMode;
  /**
   * Whether a verification FAILURE on this command may escalate to a restart.
   * Omitted or true means yes.
   *
   * This exists to separate the two things a verifier does, because they carry
   * very different risk. A verifier that returns false drives retry-on-Enter
   * (rung 2), which is pure upside: it recovers a submission a picker swallowed
   * and is what closes the measured 92.9% -> 100% delivery gap. Exhausting the
   * retries then escalates to a session restart (rung 3), which DESTROYS live
   * work if the verifier was wrong.
   *
   * An adapter that has not proven its verifier end to end can therefore be
   * given a CONFIRM-ONLY verifier: it confirms and it retries, but it is never
   * allowed to authorize the restart. Set from
   * `AgentAdapter.canEscalateOnVerificationFailure`.
   */
  escalatable?: boolean;
}

/**
 * Per-command verifier polled by `submitKeystrokes` after each Enter.
 * Returns true when the agent's transcript confirms the command was
 * processed. Adapters supply this via `getSubmissionVerifier('command-injection')`.
 *
 * Defined here so `terminal-submit-scheduler` (the lifecycle wrapper),
 * `injection-plan` (the builder), and `slash-command-verifier` (the impl)
 * can all import from one place.
 */
export type CommandVerifier = (
  command: string,
  sentAt: number,
  mode: InjectionVerifyMode,
) => Promise<boolean>;

/**
 * Who a typed text is from (#1078). `'kangentic'` (the default) is text the
 * app writes itself: a column or automation message, a nudge, a move's
 * message, another agent's message, the opening prompt. `'person'` is text a
 * person sent through the app: the phone, dictation, a Browser pane Send, a
 * Changes comment, a saved prompt picked from a menu.
 *
 * Kangentic's own text is recorded so a Text match on the user's message
 * never reads it as theirs. The default is Kangentic's on purpose: a caller
 * that forgets to say leaves its text out of the user's messages, which can
 * only keep a row from running, never make one run.
 */
export type TypedOrigin = 'kangentic' | 'person';

/**
 * Records a text Kangentic typed into a session (`recordKangenticTyped`).
 * Optional so the byte layer's tests need no database.
 */
export type TypedTextRecorder = (sessionId: string, text: string) => void;

/**
 * Free-form-content delivery options. Forwarded to PasteEngine. Re-exported
 * here as the public shape for `submitContent` callers.
 */
export type SubmitContentOptions = PasteOptions & { origin?: TypedOrigin };

/** Terminal state of one `submitKeystrokes` call. */
export type InjectionOutcome = 'confirmed' | 'unconfirmed' | 'failed' | 'aborted';

/** What happened to one command of a burst. */
export interface CommandDelivery {
  text: string;
  /**
   * Epoch ms of the FIRST Enter pressed for this command: the watermark every
   * verification of it used, and the one a later check must keep using. Null
   * when the burst was aborted before its first Enter.
   */
  firstSentAt: number | null;
  /** Whether a verifier confirmed it. Always false for an unverifiable command. */
  confirmed: boolean;
}

export interface SubmitKeystrokesResult {
  /**
   * `confirmed`   every verifiable command was seen in the transcript.
   * `unconfirmed` nothing could be checked (adapter has no verifier). NOT a
   *               failure, and deliberately distinguished: 11 of 12 adapters
   *               are in this bucket, so conflating it with `failed` would
   *               make the outcome meaningless off Claude.
   * `failed`      a verifiable command exhausted its retries.
   * `aborted`     cancelled mid-burst.
   */
  outcome: InjectionOutcome;
  /** Commands that were verifiable but never confirmed. */
  unconfirmedCommands: string[];
  /**
   * One record per command the burst reached, in delivery order. Positional
   * rather than keyed by text so two identical commands in one burst keep
   * separate records. The scheduler re-checks an unconfirmed command against
   * its `firstSentAt` before authorizing a restart, because a transcript that
   * flushes late (or a submission the CLI queued behind a running turn) can
   * prove delivery well after the burst gave up.
   */
  deliveries: CommandDelivery[];
  /** User draft cleared off the prompt, if the caller told us about one. */
  discardedDraft: string | null;
  /**
   * True when delivery interrupted a live turn. Always false since the clear
   * became Ctrl+U: injection is now non-destructive by construction, and a
   * command sent mid-turn is queued by the CLI rather than cutting it off.
   */
  interruptedTurn: boolean;
  /**
   * Why the burst stopped before a key it needed, when the session could not
   * take automated keys (`automated-keys-guard.ts`): a permission prompt, or a
   * tool call with no end. The outcome is then `failed`, and nothing past that
   * point was typed.
   */
  heldBy?: string;
  /**
   * True when an Enter landed while a permission prompt the app had not heard
   * of yet was open: its hook arrived after the Enter, dated before it, with
   * no prompt of ours behind it. The Enter most likely answered the prompt.
   * The guard makes this rare; this is the record when it happens anyway.
   */
  reachedPermissionPrompt?: boolean;
}

/** Manual-keystroke delivery options. */
export interface SubmitKeystrokesOptions {
  /** Who the commands are from. See `TypedOrigin`; Kangentic's by default. */
  origin?: TypedOrigin;
  /**
   * Explicit override for the leading clear. When unset the policy is
   * derived (see `shouldClearPrompt`): clear unless this is a fresh spawn
   * with no known draft.
   */
  sendCtrlC?: boolean;
  /**
   * True when the CLI was just spawned. At SPAWN time its prompt is empty by
   * construction, so the clear has nothing to do and sending it only adds a
   * keystroke that historically landed mid-render on Windows ConPTY (the
   * `</task>/test` glue bug). Note this is not the same as "empty at DELIVERY
   * time": fresh-spawn delivery is deferred, and a user can type during the
   * wait, which is what `pendingDraft` exists to catch.
   */
  freshlySpawned?: boolean;
  /**
   * Text the session's draft ledger believes is sitting unsubmitted in the
   * prompt. Used for two things: forcing a clear on a fresh-spawn delivery
   * where the user typed during the wait, and reporting what was discarded.
   */
  pendingDraft?: string | null;
  /** True when the agent is mid-turn, so the clear is a deliberate interrupt. */
  interruptingTurn?: boolean;
  /** Per-command verifier; commands with `verify: 'none'` skip it. */
  verifier?: CommandVerifier | null;
  /**
   * Caller cancellation. The current write/wait stops; previous writes have
   * already been queued through `sessionManager.write` and cannot be
   * un-pushed. Aborting between commands is the typical cancellation point.
   */
  signal?: AbortSignal;
  /** Diagnostic label for `[terminal-submit]` log lines. */
  source?: string;
}

/** Settle tuning. These are CAPS on a handshake, not the mechanism.
 *
 *  The old code slept a flat 100ms between keypresses, sized against the
 *  worst observed Ink picker render. That is correct on an idle machine and
 *  wrong on a busy one, which is precisely why delivery degraded under load:
 *  when the picker took longer than 100ms, the Esc landed before it mounted
 *  (a no-op), the picker then rendered, and it ate the Enter. Waiting for the
 *  render itself is fast when the machine is fast and patient when it is not.
 */
const SETTLE_IDLE_MS = 150;
/**
 * Idle window after typing a SLASH command, before the Esc that dismisses the
 * picker. Longer than the general one because the picker mounts a beat after
 * the text echoes, and Esc is only sent once now - so it has to land on a
 * picker that already exists.
 */
const SLASH_PICKER_IDLE_MS = 400;
const SETTLE_CAP_MS = 1200;
/** Bound on the post-Enter wait when nothing can be verified. */
const UNVERIFIED_SETTLE_CAP_MS = 800;
const VERIFY_POLL_MS = 25;
const VERIFY_WINDOW_MS = 400;
const MAX_SUBMIT_ATTEMPTS = 5;
/**
 * Poll-only window after the last retry, with NO further Enter.
 *
 * The retry cadence answers one question (did a picker eat the Enter?) and
 * the evidence horizon answers another (has the transcript caught up?), and
 * tying the second to the first is what made a delivered command read as
 * `failed`. Claude stamps a user turn at submit but flushes the JSONL later,
 * measured bimodal at ~780ms or ~1830ms after Enter in 2026-08 and ~330ms
 * typical on 2.1.276 (docs/architecture/automations/command-injection-measurements.md, "Measured flush latency");
 * a skill invocation adds its expansion before the stamp.
 * Five 400ms windows total 2000ms, which the slow mode alone exceeds once
 * expansion is added. Pressing Enter a sixth time would buy nothing (the
 * prompt is empty if the command went in) and risks answering whatever the
 * started turn has since put on screen, so the horizon is extended by waiting,
 * not by pressing.
 */
const LATE_FLUSH_GRACE_MS = 2000;
/**
 * A further poll-only window, again with no Enter, before a verifiable command
 * is called unconfirmed. Under load the prompt hook and the transcript both
 * land late: one overnight nudge's hook arrived 3.1 s after its first Enter,
 * and the "unconfirmed" warning had already gone out 1 s after that. The
 * delivery had worked. Pressing nothing costs only this wait, and only when
 * neither signal has come.
 */
const PASSIVE_EVIDENCE_GRACE_MS = 8000;
/**
 * A permission prompt's hook dated up to this long after an Enter still
 * counts as open when the Enter landed: the hook is written before the event
 * reaches the app, and the two clocks are the same machine's.
 */
const PROMPT_ANSWER_SKEW_MS = 100;
/** How long after an Enter a late permission hook marks that Enter as having answered it. */
const PROMPT_ANSWER_WINDOW_MS = 2000;
/**
 * Cap on the wait between Esc and the Enter that follows it.
 *
 * This is a HANDSHAKE, not a gap, and the distinction is the whole point.
 * `\x1b` and `\r` arriving in one read is the terminal's Meta encoding, so the
 * TUI receives Alt+Enter (insert a newline) instead of Esc-then-Enter. What
 * decides whether they coalesce is when the CHILD reads stdin, not when we
 * write: a busy Ink app mid-render can leave both bytes sitting in the pipe and
 * read them together no matter how long we waited between writes.
 *
 * A fixed delay was tried first and observed to fail live for exactly that
 * reason - it works when the TUI is idle and stops working when it is busy,
 * which is the same defect as the original flat 100ms sleep. Waiting for the
 * Esc's own repaint proves the child has read it, and adapts: fast when the
 * TUI is fast, patient when it is not. The cap only bounds a silent TUI.
 */
const ESC_SETTLE_CAP_MS = 400;
/**
 * Ctrl+U: clear the input line.
 *
 * Claude Code's own docs name this as the way to clear input ("Up arrow to edit
 * queued messages or Ctrl+U to clear the input line"). It replaced Ctrl+C,
 * which means CANCEL there and EXITS the CLI when pressed twice, and which did
 * not reliably clear a draft - the failure that produced
 * `Tell me about 10 planets with details/merge-pull-request`.
 *
 * Being a line-editing key rather than a signal, it also leaves a running turn
 * alone, which is what makes immediate-mode injection non-destructive.
 */
const CLEAR_LINE = '\x15';

/**
 * `TerminalSubmit` is the byte-pushing engine for getting user-facing text
 * into a PTY session. Two methods, two strategies:
 *
 * - **submitContent**: bracketed-paste delivery for free-form content (URLs,
 *   prompts, attachments). The TUI receives the text as a single paste event
 *   so special characters do not trigger key handlers. Browser-pane Send and
 *   future content-delivery paths use this.
 *
 * - **submitKeystrokes**: manual `clear? -> text -> Esc? -> Enter` keystroke
 *   sequence for slash commands and anything the TUI must interpret.
 *   `auto_command`, `/effort`, and `send_command` actions all use this.
 *
 * The two strategies are NOT interchangeable - bracket-pasting `/test` makes
 * the TUI treat it as literal text (slash-command parser never fires), and
 * sending a 2KB URL as keystrokes takes ~80 seconds and trips key handlers.
 * Callers must pick the right method for their content type.
 *
 * PROMPT-STATE POLICY LIVES HERE, not in the scheduler, because
 * `send_command` (transition-engine) and the Command Terminal call this
 * method directly and bypass the scheduler entirely. Policy at the byte layer
 * is policy everywhere.
 */
export class TerminalSubmit {
  constructor(
    private sessionManager: SessionManager,
    private pasteEngine: PasteEngine,
    private recordTyped: TypedTextRecorder | null = null,
    private recordNotDelivered: TypedTextRecorder | null = null,
  ) {}

  /**
   * Kangentic's own text that never went in: a paste that threw, or a burst that
   * failed. A text that may have gone in (`unconfirmed`) is not reported, and a
   * paste that threw is, though its text may be in: the one reader, the design
   * guide's record, then sends one more copy, never one fewer. Never throws.
   */
  private noteNotDelivered(sessionId: string, texts: ReadonlyArray<string>, origin: TypedOrigin | undefined): void {
    if (origin === 'person' || this.recordNotDelivered === null) return;
    for (const text of texts) {
      try {
        this.recordNotDelivered(sessionId, text);
      } catch (error) {
        sessionManagerReporter.report(error, { tags: { stage: 'typed_text_not_delivered' } });
      }
    }
  }

  /**
   * Record Kangentic's own text before it is typed, so a turn that ends at
   * once still finds it. Never throws: the recorder marks a session whose
   * record failed, and that session's user messages then read as unreadable.
   */
  private noteTyped(sessionId: string, texts: ReadonlyArray<string>, origin: TypedOrigin | undefined): void {
    if (origin === 'person' || this.recordTyped === null) return;
    for (const text of texts) {
      try {
        this.recordTyped(sessionId, text);
      } catch (error) {
        // The recorder marks its own failures. A throw past it leaves this text
        // unrecorded with no mark, so a turn end can read Kangentic's own
        // message as one a person typed.
        sessionManagerReporter.report(error, { tags: { stage: 'typed_text_record' } });
        console.warn(`[terminal-submit] could not record typed text for session ${sessionId.slice(0, 8)}:`, error);
      }
    }
  }

  /**
   * Bracketed-paste delivery for free-form content. Delegates to PasteEngine
   * which handles drain -> chunked write -> output settle -> \r -> submission
   * evidence with retry. See `paste-engine.ts` for the underlying algorithm
   * and timing tunables.
   */
  async submitContent(
    sessionId: string,
    text: string,
    opts: SubmitContentOptions = {},
  ): Promise<void> {
    // Pasted content is something sent into the conversation, whoever sent it.
    this.sessionManager.markUserInput(sessionId, { messageSent: true });
    const { origin, ...rest } = opts;
    const pasteOptions: PasteOptions = origin === 'person' && isSlashCommand(text) ? { ...rest, personCommand: true } : rest;
    this.noteTyped(sessionId, [text], origin);
    try {
      return await this.pasteEngine.pasteAndSubmit(sessionId, text, pasteOptions);
    } catch (error) {
      this.noteNotDelivered(sessionId, [text], origin);
      throw error;
    }
  }

  /**
   * Paste packets into the session's input and press no Enter, the way a file
   * drop lands in the prompt: a person's paste, so nothing is recorded as
   * Kangentic's. See `PasteEngine.paste`.
   */
  async pasteContent(sessionId: string, packets: readonly string[], options: PasteOnlyOptions = {}): Promise<void> {
    this.sessionManager.markUserInput(sessionId);
    return this.pasteEngine.paste(sessionId, packets, options);
  }

  /**
   * Deliver one or more commands as keystrokes.
   *
   * Each command is sanitized, then delivered as a handshake chain rather
   * than a timed sequence: every write is followed by a queue drain (so the
   * wait is measured from the PTY, not from the enqueue) and an output settle
   * (so the next keystroke lands after the TUI has actually rendered).
   *
   * Escape is sent ONLY for `/`-prefixed commands. Its job is dismissing the
   * slash-command picker, which only opens for a slash; on a plain-prose
   * command no picker exists and Esc is not a no-op on Claude Code's prompt,
   * so sending it there risks clearing the very text we just typed.
   *
   * When a command is verifiable and confirmation does not arrive, the retry
   * re-presses Enter ALONE. Esc is not repeated: Claude Code documents it as
   * "stop Claude while it is generating output", and on a non-empty prompt with
   * no picker the first press prints "Esc again to clear", so a second one would
   * delete the very command being submitted. See the attempt loop below.
   *
   * On exhaustion we do NOT write Ctrl+C. If the command actually did submit
   * and verification merely lagged, that Ctrl+C would kill the turn it just
   * started; it is also the only path that could produce two consecutive
   * Ctrl+C presses and exit the CLI. Exhaustion is reported instead, and the
   * scheduler escalates.
   */
  async submitKeystrokes(
    sessionId: string,
    commands: ReadonlyArray<string | InjectionCommand>,
    opts: SubmitKeystrokesOptions = {},
  ): Promise<SubmitKeystrokesResult> {
    let result: SubmitKeystrokesResult;
    try {
      result = await this.typeKeystrokes(sessionId, commands, opts);
    } catch (error) {
      this.noteNotDelivered(sessionId, normalizeCommands(commands).map((command) => command.text), opts.origin);
      throw error;
    }
    if (result.outcome === 'failed') this.noteNotDelivered(sessionId, result.unconfirmedCommands, opts.origin);
    return result;
  }

  /** `submitKeystrokes`' burst, before what never went in is reported. */
  private async typeKeystrokes(
    sessionId: string,
    commands: ReadonlyArray<string | InjectionCommand>,
    opts: SubmitKeystrokesOptions,
  ): Promise<SubmitKeystrokesResult> {
    const sanitized = normalizeCommands(commands);
    const source = opts.source ?? 'unknown';
    this.noteTyped(sessionId, sanitized.map((command) => command.text), opts.origin);
    const pendingDraft = opts.pendingDraft && opts.pendingDraft.length > 0 ? opts.pendingDraft : null;

    if (sanitized.length === 0) {
      return { outcome: 'unconfirmed', unconfirmedCommands: [], deliveries: [], discardedDraft: null, interruptedTurn: false };
    }

    const verifier = opts.verifier ?? null;
    const signal = opts.signal ?? new AbortController().signal;
    const shouldClear = shouldClearPrompt(opts, pendingDraft);
    const unconfirmedCommands: string[] = [];
    const deliveries: CommandDelivery[] = [];
    let sawVerifiable = false;
    let sawFailure = false;
    let reachedPermissionPrompt = false;
    // A prompt hook proves OUR text went in only when nothing else sat in the
    // prompt to be submitted with it. The clear guarantees that, and so does a
    // fresh spawn with no draft; a draft left in place does not.
    const promptHookConfirms = shouldClear || pendingDraft === null;
    const hooks = new BurstHookWatch(this.sessionManager, sessionId);

    /** The result of a burst the guard stopped before `stage`. */
    const heldResult = (reason: string, stage: string): SubmitKeystrokesResult => {
      console.warn(`[terminal-submit] ${source}: held before ${stage} for session ${sessionId.slice(0, 8)}: ${reason}`);
      const delivered = new Set(deliveries.filter((delivery) => delivery.confirmed).map((delivery) => delivery.text));
      return {
        outcome: 'failed',
        unconfirmedCommands: sanitized.map((entry) => entry.text).filter((text) => !delivered.has(text)),
        deliveries,
        discardedDraft: null,
        interruptedTurn: false,
        heldBy: reason,
      };
    };

    try {
      const heldAtStart = await this.clearanceFor(sessionId, signal, source);
      if (heldAtStart) return heldResult(heldAtStart, 'typing');

      if (shouldClear) {
        // Ctrl+U, the documented "clear the input line" key, NOT Ctrl+C.
        //
        // Claude Code's docs are explicit: "Users can now use the Up arrow to
        // edit queued messages or Ctrl+U to clear the input line." Ctrl+C means
        // CANCEL there, and two of them exit the CLI outright - so the old
        // `\x03` was both unreliable at the job we wanted (a draft survived it,
        // and the auto_command glued onto it: `Tell me about 10 planets with
        // details/merge-pull-request`) and dangerous when it did land twice.
        //
        // Ctrl+U is also a line-editing key rather than a control signal, so it
        // does NOT interrupt a running turn. That is what lets immediate mode
        // clear a stale draft without disturbing the agent mid-response.
        this.sessionManager.write(sessionId, CLEAR_LINE);
        await this.settleAfterWrite(sessionId, signal, SETTLE_CAP_MS);
      }

      for (const command of sanitized) {
        const isSlashCommand = command.text.startsWith('/');
        const canVerify = verifier !== null && command.verify !== 'none';
        if (canVerify) sawVerifiable = true;

        // Something goes into the conversation, though as the system's keys,
        // which never mark user input. Marked only once typing starts, because
        // a burst held before typing submitted nothing.
        this.sessionManager.markSystemSubmit(sessionId);
        this.sessionManager.write(sessionId, command.text);
        // A slash command gets a longer idle window, because the thing we are
        // waiting for is the PICKER, and it mounts a beat after the keystrokes
        // echo. At the ordinary 150ms idle the settle returns on the text's own
        // repaint, the single Esc then lands before the picker exists (a no-op),
        // and the picker eats the Enter - with Esc now sent at most once there
        // is no second chance to clear it. Waiting for a longer quiet period
        // catches the picker's own mount repaint and extends again if more
        // arrives, so it stays a handshake rather than a fixed sleep.
        await this.settleAfterWrite(
          sessionId,
          signal,
          SETTLE_CAP_MS,
          isSlashCommand ? SLASH_PICKER_IDLE_MS : SETTLE_IDLE_MS,
        );

        let confirmed = false;
        // The watermark for EVERY verification of this command, fixed at the
        // first Enter. It used to be re-stamped on each retry, which made every
        // later attempt blind to the first one's success: the backward scan
        // stops at the first entry older than its watermark, and a submission
        // stamped between two Enters has newer siblings (an attachment written
        // in the same instant, a pr-link a moment later) sitting between it
        // and the tail. Four of four observed live injections of a skill
        // command failed that way and were then re-run by the restart (#682).
        let commandFirstSentAt: number | null = null;
        // Pushed before the first Enter so an abort mid-command still leaves a
        // record (with a null watermark) for this position.
        const delivery: CommandDelivery = { text: command.text, firstSentAt: null, confirmed: false };
        deliveries.push(delivery);
        // The prompt hook is evidence for a user-supplied message only: a
        // command the adapter emits itself must match in the transcript.
        const hookConfirmed = (): boolean => promptHookConfirms && command.verify === 'submitted'
          && commandFirstSentAt !== null && hooks.promptSince(commandFirstSentAt);
        for (let attempt = 0; attempt < MAX_SUBMIT_ATTEMPTS; attempt++) {
          // Esc dismisses the slash picker, but it is NOT a picker-scoped key -
          // Claude Code documents it as "stop Claude while it is generating
          // output". Two consequences, and both were live bugs:
          //
          //   1. Never send it while a turn is running. Dismissing a picker
          //      would silently interrupt the agent, which is precisely the
          //      "editing a message already in flight" behaviour immediate mode
          //      must avoid. Immediate mode does not need it anyway: a message
          //      submitted mid-turn is QUEUED by the CLI and runs after.
          //   2. Never send it twice. On a non-empty prompt with no picker, the
          //      first Esc prints "Esc again to clear" - so a second one CLEARS
          //      the command we just typed. Retrying with Esc would delete the
          //      very text it is trying to submit.
          //
          // Hence: at most once, on the first attempt, and only when we are not
          // sitting on a live turn. Retries send Enter alone.
          const sendEsc = isSlashCommand && attempt === 0 && !opts.interruptingTurn;
          // A prompt that opened while the text was typed takes an Esc as a
          // denial and an Enter as yes. Neither goes in until it is gone.
          const heldBeforeKey = await this.clearanceFor(sessionId, signal, source);
          if (heldBeforeKey) return heldResult(heldBeforeKey, sendEsc ? 'Esc' : 'Enter');
          if (sendEsc) {
            // Wait for the Esc's own repaint before Enter. `\x1b` followed by
            // `\r` in ONE read is the Meta prefix, so the TUI would receive
            // Alt+Enter (insert a newline) instead of Esc-then-Enter. What
            // decides that is when the CHILD reads stdin, not when we write, so
            // neither `drain()` nor a fixed delay is sufficient - both were
            // tried and both failed on a busy TUI. Settling proves the child
            // consumed the Esc, which is the actual precondition.
            this.sessionManager.write(sessionId, '\x1b');
            await this.settleAfterWrite(sessionId, signal, ESC_SETTLE_CAP_MS);
          }

          // The Esc's settle is an await: check again right before the Enter,
          // with nothing between the check and the write.
          if (sendEsc) {
            const heldBeforeEnter = await this.clearanceFor(sessionId, signal, source);
            if (heldBeforeEnter) return heldResult(heldBeforeEnter, 'Enter');
          }
          const sentAt = Date.now();
          if (commandFirstSentAt === null) {
            commandFirstSentAt = sentAt;
            delivery.firstSentAt = sentAt;
          }
          this.sessionManager.write(sessionId, '\r');
          await this.sessionManager.drain(sessionId);

          if (!canVerify || !verifier) break;

          const firstSentAt = commandFirstSentAt;
          confirmed = await this.pollForConfirmation(verifier, command, firstSentAt, signal, VERIFY_WINDOW_MS, hookConfirmed);
          if (confirmed) break;
          // An Enter that met a prompt the app had not heard of yet answered
          // it. Pressing again would answer whatever came next.
          if (hooks.promptAnsweredBy(sentAt) && !hooks.promptSince(firstSentAt)) {
            reachedPermissionPrompt = true;
            break;
          }
        }

        if (canVerify && verifier && !confirmed && commandFirstSentAt !== null && !reachedPermissionPrompt) {
          // Retries exhausted; keep looking without pressing. See
          // LATE_FLUSH_GRACE_MS and PASSIVE_EVIDENCE_GRACE_MS for why the
          // horizon and the Enter count are separate budgets.
          confirmed = await this.pollForConfirmation(
            verifier, command, commandFirstSentAt, signal, LATE_FLUSH_GRACE_MS + PASSIVE_EVIDENCE_GRACE_MS, hookConfirmed,
          );
        }
        delivery.confirmed = canVerify && confirmed;
        if (canVerify) {
          if (!confirmed) {
            unconfirmedCommands.push(command.text);
            sawFailure = true;
            const firstEnterIso = commandFirstSentAt === null ? 'none' : new Date(commandFirstSentAt).toISOString();
            console.warn(
              `[terminal-submit] ${source}: "${command.text}" unconfirmed after ${MAX_SUBMIT_ATTEMPTS} attempts `
                + `plus a ${LATE_FLUSH_GRACE_MS + PASSIVE_EVIDENCE_GRACE_MS}ms grace (first Enter at ${firstEnterIso})`,
            );
          }
        } else {
          // Nothing to check against; give the TUI a bounded moment so a
          // following command does not race this one's render.
          await this.settleAfterWrite(sessionId, signal, UNVERIFIED_SETTLE_CAP_MS);
        }
        if (
          !confirmed && commandFirstSentAt !== null
          && hooks.promptAnsweredBy(commandFirstSentAt) && !hooks.promptSince(commandFirstSentAt)
        ) {
          reachedPermissionPrompt = true;
        }
        if (reachedPermissionPrompt) {
          // The rest of the burst would type into whatever the answered prompt
          // let run. Nothing more goes in.
          sawFailure = true;
          console.warn(`[terminal-submit] ${source}: an Enter reached a permission prompt in session ${sessionId.slice(0, 8)}; stopping the burst`);
          break;
        }
      }

      const outcome: InjectionOutcome = sawFailure ? 'failed' : sawVerifiable ? 'confirmed' : 'unconfirmed';
      console.log(
        `[terminal-submit] ${source}: ${outcome} - delivered ${sanitized.length} command(s) to ` +
          `session ${sessionId.slice(0, 8)}: ${sanitized.map((entry) => entry.text).join(' | ')}`,
      );
      return {
        outcome,
        unconfirmedCommands,
        deliveries,
        discardedDraft: shouldClear ? pendingDraft : null,
        // Always false now: the clear is Ctrl+U (line editing), which leaves a
        // running turn alone, and Esc is suppressed while a turn is live. The
        // field stays so the outcome notice keeps a slot for a genuine
        // interruption if one is ever reintroduced deliberately.
        interruptedTurn: false,
        ...(reachedPermissionPrompt ? { reachedPermissionPrompt: true } : {}),
      };
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
      if (message.includes('abort')) {
        // Every other outcome logs a line; without this one a cancelled burst
        // (a suspend, a restart, or a newer burst for the same task) ended with
        // no outcome in the log at all, which read as a burst that never ran.
        const pressedCount = deliveries.filter((delivery) => delivery.firstSentAt !== null).length;
        console.log(
          `[terminal-submit] ${source}: aborted - stopped after ${pressedCount} of ${sanitized.length} command(s) to `
            + `session ${sessionId.slice(0, 8)}: ${sanitized.map((entry) => entry.text).join(' | ')}`,
        );
        return {
          outcome: 'aborted',
          unconfirmedCommands,
          deliveries,
          discardedDraft: shouldClear ? pendingDraft : null,
          // See `SubmitKeystrokesResult.interruptedTurn`: always false while the
          // clear is Ctrl+U and Esc is suppressed during a live turn.
          interruptedTurn: false,
        };
      }
      console.error(`[terminal-submit] ${source}: keystroke delivery failed: ${message}`);
      throw caughtError;
    } finally {
      hooks.dispose();
    }
  }

  /**
   * Null when the session may take automated keys now, else wait for it to
   * clear (`automated-keys-guard.ts`), however long that takes: a message is
   * held behind a long tool call, never dropped. Returns why only when the
   * session exited first. An abort throws, as every other wait in a burst does.
   */
  private async clearanceFor(sessionId: string, signal: AbortSignal, source: string): Promise<string | null> {
    const result = await waitUntilAutomatedKeysClear(this.sessionManager, sessionId, { signal, source });
    if (result === 'clear') return null;
    if (result === 'aborted') throw new Error('aborted');
    return SESSION_EXITED_REASON;
  }

  /**
   * Drain the write queue, then wait for the TUI's render to settle.
   *
   * The drain is what makes the wait meaningful: `sessionManager.write`
   * enqueues, and the queue drains over later ticks, so a delay measured
   * without it is a delay from the enqueue rather than from the PTY.
   *
   * Observes `'data-tap'`, not `'data'`. The `'data'` event is gated on
   * renderer focus and is default-closed, and auto_command injection normally
   * targets a session whose terminal is NOT the one on screen - observing
   * `'data'` would silently degrade every such delivery to the wall-clock cap.
   */
  private async settleAfterWrite(
    sessionId: string,
    signal: AbortSignal,
    capMs: number,
    idleMs: number = SETTLE_IDLE_MS,
  ): Promise<void> {
    // Tapped before the drain, so the pty host is already forwarding this
    // session's bytes when the write's response comes back.
    const releaseTap = this.sessionManager.subscribeDataTap(sessionId);
    try {
      await this.sessionManager.drain(sessionId);
      await waitForOutputSettle(this.sessionManager, sessionId, {
        event: 'data-tap',
        idleMs,
        capMs,
        floorMs: 0,
        signal,
        abortError: () => new Error('aborted'),
      });
    } finally {
      releaseTap();
    }
  }

  /**
   * Poll the verifier for `windowMs`. This does NOT re-fire Enter itself; the
   * caller's attempt loop re-presses Enter ALONE, and the trailing grace call
   * presses nothing.
   *
   * `sentAt` is the command's FIRST Enter on every call, including retries and
   * the grace: the verifier bounds its scan to entries at or after it, and a
   * submission the first Enter produced is exactly what a later poll must be
   * able to confirm.
   *
   * Esc is sent at most once, on the first attempt only (`attempt === 0`, and
   * never while interrupting a live turn): a second Esc would clear the command
   * that is already typed, and an Esc mid-turn interrupts the agent.
   */
  private async pollForConfirmation(
    verifier: CommandVerifier,
    command: InjectionCommand,
    sentAt: number,
    signal: AbortSignal,
    windowMs: number,
    /** Evidence other than the transcript (the prompt hook), checked each poll. */
    alsoConfirmed: () => boolean = () => false,
  ): Promise<boolean> {
    const deadline = Date.now() + windowMs;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error('aborted');
      if (alsoConfirmed()) return true;
      if (await verifier(command.text, sentAt, command.verify)) return true;
      await waitMs(VERIFY_POLL_MS, signal);
    }
    return alsoConfirmed();
  }
}

/**
 * The hook events a burst's session reports while the burst runs: its prompt
 * hooks, which confirm a submission when the transcript is slow, and its
 * permission prompts, which say an Enter met a prompt the app had not heard of.
 */
class BurstHookWatch {
  private readonly prompts: number[] = [];
  private readonly permissionHooks: Array<{ ts: number; seenAt: number }> = [];

  private readonly onEvent = (eventSessionId: string, event: SessionEvent): void => {
    if (eventSessionId !== this.sessionId) return;
    if (event.type === EventType.Prompt && event.detail !== PromptReason.PtyActivity) {
      this.prompts.push(event.ts);
    } else if (event.type === EventType.Idle && event.detail === IdleReason.Permission) {
      this.permissionHooks.push({ ts: event.ts, seenAt: Date.now() });
    }
  };

  constructor(private readonly sessionManager: SessionManager, private readonly sessionId: string) {
    sessionManager.on('event', this.onEvent);
  }

  dispose(): void {
    this.sessionManager.off('event', this.onEvent);
  }

  /** A prompt the agent received, dated at or after `sinceMs`. */
  promptSince(sinceMs: number): boolean {
    return this.prompts.some((ts) => ts >= sinceMs);
  }

  /**
   * A permission prompt's hook that arrived after the Enter at `enterAt` but is
   * dated before it: the prompt was on screen when the Enter landed.
   */
  promptAnsweredBy(enterAt: number): boolean {
    return this.permissionHooks.some((hook) => hook.seenAt >= enterAt
      && hook.ts <= enterAt + PROMPT_ANSWER_SKEW_MS
      && hook.seenAt - enterAt <= PROMPT_ANSWER_WINDOW_MS);
  }
}

/**
 * Whether to clear the prompt before typing.
 *
 * Warm sessions always clear: it is the only way to guarantee the command
 * cannot concatenate onto a draft, and the user initiated the move that is
 * injecting it. A fresh spawn skips the clear because its prompt is empty by
 * construction - UNLESS the draft ledger saw the user type during the
 * deferred wait, which is the realistic path to the reported
 * `instead can we/pull-request` bug.
 */
function shouldClearPrompt(opts: SubmitKeystrokesOptions, pendingDraft: string | null): boolean {
  if (opts.sendCtrlC !== undefined) return opts.sendCtrlC;
  if (!opts.freshlySpawned) return true;
  return pendingDraft !== null;
}

/** Sanitize, drop empties, and default a bare string to unverifiable. */
function normalizeCommands(commands: ReadonlyArray<string | InjectionCommand>): InjectionCommand[] {
  const normalized: InjectionCommand[] = [];
  for (const entry of commands) {
    const raw = typeof entry === 'string' ? { text: entry, verify: 'none' as const } : entry;
    const text = sanitizeForPty(raw.text);
    if (text.length === 0) continue;
    // Carry `escalatable` through. Nothing in this file reads it today (the
    // scheduler filters the caller's own array), but rebuilding the object
    // without it makes the conversion lossy: the first code here that ever
    // consults the flag would silently see `undefined`, which the field's
    // contract reads as "escalation allowed" - the opposite of what a
    // confirm-only adapter declared.
    normalized.push({ text, verify: raw.verify, escalatable: raw.escalatable });
  }
  return normalized;
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
