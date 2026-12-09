import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { i18n } from '@lingui/core';
import { rejectionMessage } from '../lib/ipc-error';
import { msg } from '@lingui/core/runtime-macro';
import { useConfigStore } from '../stores/config-store';
import { useDictationStore } from '../stores/dictation-store';
import { useKeybinding } from './useKeybinding';
import { resolveDictationTarget } from '../utils/dictation-target';
import { createDictationSink, type DictationSink } from '../utils/dictation-sink';
import { mayAutoSubmit } from '../utils/text-target';
import { probeGuestField, type GuestFieldProbe } from '../utils/guest-text-target';
import { startAudioCapture, type AudioCaptureHandle } from '../audio/audio-capture';
import { isMouseCombo } from '../../shared/keybindings/keybindings';
import { isMouseComboButton, matchesCombo } from '../utils/keybindings';
import { decidePress, holdEndFromPointer } from '../utils/dictation-hold';
import type { DictationHoldEndReason } from '../../shared/types';
import { isRebindCaptureActive } from '../utils/rebind-state';
import {
  resolveBrowserNavigationTarget,
  resolveBrowserNavigationTargetForGuest,
} from '../utils/browser-navigation-registry';
import { navigateFromMouse } from '../utils/page-back-registry';
import { isPopOutWindow } from '../pop-out/read-descriptor';
import {
  PUSH_TO_TALK_ACTION_ID as ACTION_ID,
  usePushToTalkCombo,
  usePushToTalkMouseButtons,
  type NavigationMouseButton,
} from '../utils/push-to-talk-buttons';

/**
 * Below this, a press is a CLICK rather than a hold, and means "take one back
 * or forward step" (`navigateFromMouse`) instead of "dictate".
 *
 * Mouse:Back is both push-to-talk and the near-universal browser Back button,
 * and the two are separable because push-to-talk is a hold. A tap this short
 * yields an utterance with no usable audio in it - it was already dead input -
 * so reclaiming it costs nothing. Dictation still STARTS on press, so a real
 * hold loses none of its first word; a short release cancels it and takes the
 * step, if there is one.
 *
 * Only a MOUSE combo takes this path. A keyboard binding keeps the old
 * behaviour, since no browser navigates on a tapped key.
 */
const NAVIGATION_TAP_MS = 200;

/** How long the "still sending the last one" refusal stays up. Long enough to
 *  read, short enough that it is gone before the user's next attempt. */
const BUSY_NOTICE_MS = 1600;

/** Spoken phrases that clear the current dictation instead of committing it.
 *  Only a STANDALONE utterance equal to one of these clears (safe + predictable);
 *  the phrase appearing inside a longer sentence is committed verbatim. */
const CLEAR_PHRASES = ['scratch that', 'clear that', 'start over', 'clear'];

/** Clear a `busy` refusal after it has been read. Self-clearing, because
 *  nothing transitions OUT of a refusal: no capture was started, so no release
 *  will arrive to end it. Guarded on the status still being `busy` so a press
 *  that succeeds in the meantime is not reset out from under itself. */
function clearBusyNoticeLater(): void {
  window.setTimeout(() => {
    if (useDictationStore.getState().status === 'busy') useDictationStore.getState().reset();
  }, BUSY_NOTICE_MS);
}

function isClearCommand(text: string): boolean {
  const normalized = text.trim().toLowerCase().replace(/[.,!?]+$/, '').trim();
  return CLEAR_PHRASES.includes(normalized);
}

/** Collapse CR/LF to spaces so a live-typed partial never accidentally submits. */
function sanitizeInline(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

/**
 * The Zipformer emits uppercase, unpunctuated tokens, which then flip to the
 * accurate model's sentence-cased, punctuated text on release - a jarring
 * change. Lowercase such a partial and capitalize its first letter so the
 * preview already reads like the final text (just without final punctuation).
 *
 * Only text in the Zipformer's shape is recased. A partial that already holds a
 * lowercase letter is left as written: Nemotron and the chunked Whisper models
 * case their own text, and lowercasing it would erase "I", names and a
 * sentence's capitals. Text with sentence punctuation came from a punctuating
 * model, so a refined acronym ("API.") keeps its capitals. A script with no
 * case (Chinese, Japanese, Korean, Arabic) is left alone too, or "GPU" inside it
 * would read "gpu". Unicode classes, so a Cyrillic or Greek partial is treated
 * the same as a Latin one.
 */
export function toPreviewCase(text: string): string {
  if (/[\p{Ll}\p{Lo}.,!?;:\u{3001}\u{3002}\u{FF01}\u{FF0C}\u{FF1A}\u{FF1B}\u{FF1F}]/u.test(text)) return text;
  return text.toLowerCase().replace(/\p{L}/u, (char) => char.toUpperCase());
}

/**
 * Bridge so the popup / docked-bar Send / Clear / Cancel buttons reach the
 * hook instance mounted in this window (each window is its own renderer, with
 * its own copy of this module), which owns the finalize + commit + clear logic.
 * Re-registered on every mount, so resetting on a Fast Refresh is correct.
 *
 * `moveToInput` is how a Browser pane hands a running hold to its note when
 * drawing starts: the target is otherwise fixed at the press.
 */
// hmr-safe: reset on every mount; the useDictation effect fills it again.
export const dictationPopupActions: {
  commit: () => void;
  clear: () => void;
  cancel: () => void;
  moveToInput: (element: HTMLInputElement) => void;
  detachInput: (element: HTMLInputElement) => boolean;
} = {
  commit: () => undefined,
  clear: () => undefined,
  cancel: () => undefined,
  moveToInput: () => undefined,
  detachInput: () => false,
};

/**
 * Push-to-talk orchestration. Mounted once per window through the
 * `DictationHost` leaf in `WindowDictation`, in the main window and in each
 * pop-out, since every window is its own renderer with its own focus. Main
 * sends a session's text back to the window that started it. Press (held key /
 * mouse button) requests the mic, starts a dictation session, captures audio
 * (downsampled to 16 kHz mono PCM) and streams it to the main funnel. The live
 * surface (popup / docked bar / live) is chosen by the `experience` setting:
 * `live` types partials straight into the focused target; the others preview
 * and commit on release. Inert unless dictation is enabled in settings.
 *
 * The target may be a terminal, any focused text field in the app, a rich-text
 * host, or a field inside a browser guest page. Which it is, and how text
 * reaches it, is the SINK's business - see `utils/dictation-sink.ts`. This hook
 * never branches on it, so the lifecycle here is the same either way.
 */
export function useDictation(): void {
  const configLoaded = useConfigStore((state) => state.configLoaded);
  const enabled = useConfigStore((state) => state.globalConfig.dictation?.enabled ?? false);
  const engineMode = useConfigStore((state) => state.globalConfig.dictation?.engineMode ?? 'auto');
  const modelId = useConfigStore((state) => state.globalConfig.dictation?.modelId ?? null);
  const liveModelId = useConfigStore((state) => state.globalConfig.dictation?.liveModelId ?? null);
  const mode = useConfigStore((state) => state.globalConfig.dictation?.mode);
  const language = useConfigStore((state) => state.globalConfig.dictation?.language ?? 'en');
  const autoSubmit = useConfigStore((state) => state.globalConfig.dictation?.autoSubmit ?? true);
  const releaseBufferMs = useConfigStore((state) => state.globalConfig.dictation?.releaseBufferMs ?? 250);
  // Live is the only experience now: the transcript types straight into the
  // resolved target. (The popup/docked surfaces are retired.)
  const experience: 'popup' | 'docked' | 'live' = 'live';
  const combo = usePushToTalkCombo();
  // Which mouse buttons push-to-talk holds while dictation is on. Both are
  // rebindable, so neither direction may be assumed. Only these go through
  // tap-vs-hold arbitration here; every other back or forward press is plain
  // navigation, owned by `useBrowserMouseNavigation`, which reads this same set.
  // Every window answers the same way, a pop-out included, since each runs its
  // own push-to-talk.
  const pushToTalkButtons = usePushToTalkMouseButtons();
  const boundToMouseBack = pushToTalkButtons.has('back');
  const boundToMouseForward = pushToTalkButtons.has('forward');

  // `true` while the push-to-talk input is held, and what tells the release
  // handler to act.
  const activeRef = useRef(false);
  const partialUnsubscribeRef = useRef<(() => void) | null>(null);
  const finalUnsubscribeRef = useRef<(() => void) | null>(null);
  const captureRef = useRef<AudioCaptureHandle | null>(null);
  // Where this utterance's text goes, resolved once at press time. Held in a ref
  // rather than in the store because an input target is a live DOM node: it
  // cannot be snapshotted across a Fast Refresh, and parking one in a global
  // store would keep a detached node alive after its pane closed. The store
  // carries only what the chip needs to render (see `targetKind`).
  const sinkRef = useRef<DictationSink | null>(null);
  // How many PCM frames we have streamed for the current utterance. Passed to
  // `stop` as the drain target so finalize waits for the tail to be ingested
  // before decoding (the audio frames race the stop invoke over IPC).
  const framesSentRef = useRef(0);
  // Whether this utterance's live model writes all caps
  // (`DictationStartResult.sentenceCaseFinal`), so its committed text can be
  // that model's own. Only then is a final recased, and only in the all-caps
  // shape; with any other live model a cased "GPU" or "OK" is typed as written.
  const sentenceCaseFinalRef = useRef(false);
  /** Terminal sessions with an auto-submit paste in flight in the main process.
   *
   *  A SET of session ids, not a boolean. What the paste has to be protected from
   *  is fresh bytes splitting its bracketed content, and only a write to the SAME
   *  PTY can do that - a different terminal, a text input, the note field, and a
   *  guest page are all incapable of it. As one global flag this blocked them
   *  all, which is what made push-to-talk go dead after dictating into a terminal
   *  and then clicking over to the Browser pane.
   *
   *  The window is longer than it sounds. `terminal-submit.ts` deliberately waits
   *  for the TUI to settle rather than sleeping a fixed amount (`SETTLE_CAP_MS`
   *  1200, plus an Esc handshake and a verify poll), because a fixed delay breaks
   *  on a busy machine. So it is fast when the machine is idle and stretches past
   *  two seconds when it is not - measured at 2.1s of dead push-to-talk on a
   *  loaded box, which is why this read as "works sometimes". */
  const submittingSessionsRef = useRef<Set<string>>(new Set());
  // True from a release until its text has gone out: the trailing-capture buffer
  // and the `stop` round trip, which runs long while a cold refinement model
  // loads. A press in that span is refused (`decidePress`).
  const finalizingRef = useRef(false);
  // Counts starts. A release before `start` returns finds no session to stop,
  // so the next press may start again while the first start is still awaiting.
  // `activeRef` is the newer press's by then, so each start keeps its own number
  // and backs out, touching only what it created, once a newer one has begun.
  const startGenerationRef = useRef(0);
  /** `performance.now()` at the press that started this hold, for the trace. */
  const holdStartedAtRef = useRef<number | null>(null);
  /** When a GUEST-forwarded press landed, in MAIN's `Date.now()` clock.
   *
   *  Separate from `pressedAtRef` because the two are different time origins and
   *  must never be subtracted from each other: window events carry a
   *  `performance.now()`-based `timeStamp`, guest events carry main's wall
   *  clock. */
  const guestPressedAtRef = useRef<number | null>(null);
  /** When the current press landed, for telling a navigation TAP from a hold.
   *
   *  The EVENT's timestamp, not `Date.now()` at handler time. The press kicks off
   *  `startDictation`, whose mic permission, engine start, and AudioWorklet load
   *  congest the event loop for a few hundred milliseconds - measured at 414ms of
   *  wall clock for an 80ms timer. A handler-time clock would read that congestion
   *  as part of the user's press and misfile a real tap as a hold. `timeStamp` is
   *  stamped when the browser created the event, so it measures the finger. */
  const pressedAtRef = useRef<number | null>(null);
  /** False while a mouse press is still inside its tap window, where a release
   *  is a back tap and not dictation. The chip is held back until it passes
   *  (`concealed` in the dictation store), so a tap never flashes it. A
   *  recording that begins after the window (a cold engine) shows at once. */
  const tapWindowElapsedRef = useRef(true);
  const tapWindowTimerRef = useRef<number | null>(null);
  // Latest config read by the press/release handlers without re-arming them.
  // Written on commit (a layout effect), never during render, which the
  // compiler rules forbid.
  const optionsRef = useRef({ engineMode, modelId, liveModelId, mode, language, autoSubmit, releaseBufferMs, experience });
  useLayoutEffect(() => {
    optionsRef.current = { engineMode, modelId, liveModelId, mode, language, autoSubmit, releaseBufferMs, experience };
  });

  /** Drop this utterance's transient handles. Called on every path that ends a
   *  dictation - commit, cancel, release, an abandoned start, and unmount - so
   *  it is also where the sink is released, which keeps an input target's DOM
   *  node from being held alive by this ref after its pane has closed. */
  const cleanupSubscriptions = useCallback(() => {
    partialUnsubscribeRef.current?.();
    partialUnsubscribeRef.current = null;
    finalUnsubscribeRef.current?.();
    finalUnsubscribeRef.current = null;
    sinkRef.current = null;
  }, []);

  const stopCapture = useCallback(() => {
    captureRef.current?.stop();
    captureRef.current = null;
  }, []);

  /** Erase whatever `live` mode typed into the target. */
  const eraseLiveText = useCallback(() => {
    sinkRef.current?.clear();
  }, []);

  /** End the tap window early: the hold ended, or the press was a tap. */
  const closeTapWindow = useCallback(() => {
    if (tapWindowTimerRef.current !== null) window.clearTimeout(tapWindowTimerRef.current);
    tapWindowTimerRef.current = null;
    tapWindowElapsedRef.current = true;
  }, []);

  /**
   * A mouse press opens its tap window. When the press outlasts it, the hold is
   * dictation after all: show the chip, and type the partial that arrived while
   * it was hidden.
   */
  const openTapWindow = useCallback(() => {
    closeTapWindow();
    tapWindowElapsedRef.current = false;
    tapWindowTimerRef.current = window.setTimeout(() => {
      tapWindowTimerRef.current = null;
      tapWindowElapsedRef.current = true;
      const state = useDictationStore.getState();
      if (!state.concealed) return;
      state.reveal();
      if (state.partialText.length > 0 && optionsRef.current.experience === 'live') {
        sinkRef.current?.write(sanitizeInline(state.partialText));
      }
    }, NAVIGATION_TAP_MS);
  }, [closeTapWindow]);

  const startDictation = useCallback(async (): Promise<void> => {
    // Ignore a press while already recording or finishing. Callers ask
    // `decidePress` first, and this is the last line behind them.
    if (activeRef.current || finalizingRef.current) return;
    // Resolved BEFORE the paste guard below, which needs to know the target to
    // decide whether the guard even applies. Still synchronous, and still the
    // first thing after the cheap latches: this runs inside the capture-phase
    // press handler, before the `mousedown` whose default would move focus, so
    // `document.activeElement` is what the user was in when they pressed.
    const target = resolveDictationTarget();
    // Only the terminal whose paste is still landing is off limits.
    if (target?.kind === 'terminal' && submittingSessionsRef.current.has(target.sessionId)) {
      // Say so. Silently dropping the press is what made a two-second wait read
      // as a broken button.
      useDictationStore.getState().setBusy(target.sessionId);
      clearBusyNoticeLater();
      return;
    }
    activeRef.current = true;
    const generation = ++startGenerationRef.current;
    const superseded = (): boolean => startGenerationRef.current !== generation;
    framesSentRef.current = 0;
    sentenceCaseFinalRef.current = false;
    // Before the sink is built: `cleanupSubscriptions` releases the sink too, so
    // building first would hand the fresh one straight back.
    cleanupSubscriptions();
    // A guest target needs a round trip into the `<webview>` to learn WHICH field
    // has focus, so the sink for it is built after the probe below rather than
    // here. Everything else resolves synchronously and is built now, so the very
    // first partial has somewhere to go.
    if (target && target.kind !== 'guest' && target.kind !== 'refused') {
      const submittingSessionId = target.kind === 'terminal' ? target.sessionId : null;
      sinkRef.current = createDictationSink(target, {
        onSubmitStarted: () => {
          if (submittingSessionId) submittingSessionsRef.current.add(submittingSessionId);
        },
        onSubmitSettled: () => {
          if (submittingSessionId) submittingSessionsRef.current.delete(submittingSessionId);
        },
      });
    }
    // Main sends a session's text only to the window that started it. Matching
    // the id as well keeps a routing slip from typing another window's words here.
    partialUnsubscribeRef.current = window.electronAPI.dictation.onPartial((dictationSessionId, text) => {
      const state = useDictationStore.getState();
      if (state.status !== 'recording' || state.dictationSessionId !== dictationSessionId) return;
      const preview = toPreviewCase(text);
      state.setPartial(preview);
      // Live experience: replace the previous partial with the new one straight
      // in the focused target (an append-only streaming engine feels live).
      // Not while the press may still be a back tap: each partial is the whole
      // utterance so far, so the reveal writes the latest one.
      if (optionsRef.current.experience === 'live' && !state.concealed) {
        sinkRef.current?.write(sanitizeInline(preview));
      }
    });
    finalUnsubscribeRef.current = window.electronAPI.dictation.onFinal((dictationSessionId, text) => {
      if (useDictationStore.getState().dictationSessionId !== dictationSessionId) return;
      useDictationStore.setState({ finalText: sentenceCaseFinalRef.current ? toPreviewCase(text) : text });
    });

    // The dictation session id once `start` returns, so the catch can cancel a
    // session created before a later mic-capture failure (otherwise the
    // main-process engine stays pinned by a leaked active entry).
    let startedSessionId: string | null = null;
    try {
      const permission = await window.electronAPI.dictation.requestMic();
      // A newer press owns the subscriptions, the sink and the store now.
      if (superseded()) return;
      if (permission !== 'granted') {
        activeRef.current = false;
        cleanupSubscriptions();
        useDictationStore.getState().setError(
          permission === 'denied'
            ? i18n._(msg`Microphone access was denied. Enable it in your OS settings.`)
            : i18n._(msg`No microphone is available.`),
        );
        return;
      }
      // The key may have been released during the permission await.
      if (!activeRef.current) {
        cleanupSubscriptions();
        useDictationStore.getState().reset();
        return;
      }

      const outcome = await window.electronAPI.dictation.start({
        engineMode: optionsRef.current.engineMode,
        modelId: optionsRef.current.modelId,
        liveModelId: optionsRef.current.liveModelId,
        mode: optionsRef.current.mode,
        language: optionsRef.current.language,
      });
      // Another window's dictation is still recording or sending, and one engine
      // serves every window. Main started nothing, so there is nothing to
      // cancel; say so, as the busy terminal refusal above does.
      if ('refused' in outcome) {
        if (superseded()) return;
        activeRef.current = false;
        cleanupSubscriptions();
        useDictationStore.getState().setBusyInOtherWindow();
        clearBusyNoticeLater();
        return;
      }
      const result = outcome;
      startedSessionId = result.dictationSessionId;
      if (superseded()) {
        void window.electronAPI.dictation.cancel(result.dictationSessionId).catch(() => undefined);
        return;
      }
      sentenceCaseFinalRef.current = result.sentenceCaseFinal === true;
      // The release found no session in the store, since `beginRecording` is
      // below, so a session it overtook is ours to cancel.
      const abandonSession = async (): Promise<void> => {
        await window.electronAPI.dictation.cancel(result.dictationSessionId);
        cleanupSubscriptions();
        useDictationStore.getState().reset();
      };
      // Released during the start await.
      if (!activeRef.current) {
        await abandonSession();
        return;
      }
      // The guest round trip happens HERE, after the mic and engine are up, so
      // its 1-2ms rides in the gap that already exists rather than adding to the
      // press latency. Only now can we know whether the guest's own focus is on
      // a writable field - if it is not, this resolves to no target, which is
      // honest: the user is focused on a page, not on somewhere to type.
      let guestProbe: GuestFieldProbe | null = null;
      if (target?.kind === 'guest') {
        guestProbe = await probeGuestField(target.webview);
        if (superseded()) {
          void window.electronAPI.dictation.cancel(result.dictationSessionId).catch(() => undefined);
          return;
        }
        // Released during the probe.
        if (!activeRef.current) {
          await abandonSession();
          return;
        }
        if (guestProbe?.eligible) {
          sinkRef.current = createDictationSink(target, {
            // Never called: a guest field is filled, never submitted, so there is
            // no paste to protect. Present only to satisfy the shared shape.
            onSubmitStarted: () => {},
            onSubmitSettled: () => {},
            guestAnchor: {
              baseValue: guestProbe.value,
              anchorStart: guestProbe.selectionStart,
              anchorEnd: guestProbe.selectionEnd,
              richText: guestProbe.richText === true,
            },
          });
        }
      }
      // A guest whose own focus is not writable resolves to NO target, exactly as
      // if nothing were focused - except that the reason travels with it, so the
      // chip can say "password" rather than the untrue "nothing focused".
      const resolved = target?.kind === 'guest' && !guestProbe?.eligible ? null : target;
      const refusal: 'password' | null = target?.kind === 'refused'
        ? target.reason
        : guestProbe?.reason === 'password' ? 'password' : null;

      useDictationStore.getState().beginRecording(result.dictationSessionId, {
        sessionId: resolved?.kind === 'terminal' ? resolved.sessionId : null,
        kind: resolved && resolved.kind !== 'refused'
          // Both a guest field and a rich-text host report as 'input': the chip
          // only asks "is there somewhere to type", and both answer yes. The
          // sink already holds the real target, so nothing downstream loses the
          // distinction.
          ? (resolved.kind === 'terminal' ? 'terminal' : 'input')
          : null,
        element: resolved?.kind === 'input' ? resolved.element : null,
        contentEditableElement: resolved?.kind === 'contenteditable' ? resolved.element : null,
        refusal,
        // Hidden while a mouse press may still be a back tap.
        concealed: !tapWindowElapsedRef.current,
        // Anchored even on a refusal, so the explanation appears against the
        // field the user is looking at rather than in a far corner.
        // Narrowed on `target.kind` rather than cast: the two facts (a probe ran,
        // so the target was a guest) are tied together here instead of resting on
        // an invariant a later edit could break silently.
        guestRect: guestProbe?.rect && target?.kind === 'guest'
          ? { webview: target.webview, rect: guestProbe.rect }
          : null,
        // What release will ACTUALLY do, so the chip's hint is not a promise the
        // sink then refuses to keep: a field inside a multi-field form never
        // auto-submits, whatever the setting says, and a guest field never
        // auto-submits at all (see `guest-text-target.ts`'s header for why).
        willSubmit: !!resolved && resolved.kind !== 'refused' && optionsRef.current.autoSubmit && (
          resolved.kind === 'terminal'
            ? true
            : resolved.kind === 'input'
              ? mayAutoSubmit(resolved.element)
              // Enter in a rich-text editor is a newline, never a commit; and a
              // GUEST field is only ever filled, never submitted.
              : false
        ),
      });

      // Start capturing and streaming audio frames into the funnel. The frame
      // counter is the drain target passed to `stop` on release.
      const handle = await startAudioCapture((pcm) => {
        window.electronAPI.dictation.sendAudioChunk({
          dictationSessionId: result.dictationSessionId,
          seq: framesSentRef.current++,
          pcm,
        });
      });
      // Released while the audio graph started, and pressed again: this capture
      // and its session are the old press's, and nothing else will stop them.
      if (superseded()) {
        handle.stop();
        void window.electronAPI.dictation.cancel(result.dictationSessionId).catch(() => undefined);
        return;
      }
      captureRef.current = handle;
      // Released while the audio graph was starting: tear it back down. The
      // release handler already finalized; just stop the now-orphaned capture.
      if (!activeRef.current) {
        stopCapture();
      }
    } catch (error) {
      if (superseded()) {
        if (startedSessionId) void window.electronAPI.dictation.cancel(startedSessionId).catch(() => undefined);
        return;
      }
      activeRef.current = false;
      stopCapture();
      // The session may have been created before the throw (mic capture failed
      // after `start`): cancel it so the main-process engine is not pinned by a
      // leaked active entry.
      if (startedSessionId) {
        void window.electronAPI.dictation.cancel(startedSessionId).catch(() => undefined);
      }
      cleanupSubscriptions();
      // The error's own text is shown as written; only the fallback translates.
      useDictationStore.getState().setError(
        error instanceof Error ? rejectionMessage(error) : i18n._(msg`Dictation failed to start`),
      );
    }
  }, [cleanupSubscriptions, stopCapture]);

  const commitFinal = useCallback(async (): Promise<void> => {
    const { targetSessionId, targetKind, finalText } = useDictationStore.getState();
    if (finalText.trim().length > 0) {
      if (targetKind === 'input') {
        // An input is written in this renderer, so there is no commit IPC for it.
        sinkRef.current?.submit(sanitizeInline(finalText), optionsRef.current.autoSubmit);
      } else if (targetSessionId) {
        try {
          await window.electronAPI.dictation.commit(targetSessionId, finalText);
        } catch {
          // Best-effort injection; nothing actionable on failure.
        }
      }
    }
    cleanupSubscriptions();
    useDictationStore.getState().reset();
  }, [cleanupSubscriptions]);

  const cancelDictation = useCallback(async (): Promise<void> => {
    activeRef.current = false;
    closeTapWindow();
    stopCapture();
    const { dictationSessionId } = useDictationStore.getState();
    if (dictationSessionId) {
      try {
        await window.electronAPI.dictation.cancel(dictationSessionId);
      } catch {
        // ignore
      }
    }
    cleanupSubscriptions();
    useDictationStore.getState().reset();
  }, [cleanupSubscriptions, closeTapWindow, stopCapture]);

  /** Clear / start over: wipe any live-typed text from the terminal and abort the
   *  current utterance (the user redoes it on the next press). Used by the Clear
   *  button and the "scratch that" voice command. */
  const clearDictation = useCallback(async (): Promise<void> => {
    eraseLiveText();
    await cancelDictation();
  }, [eraseLiveText, cancelDictation]);

  const finalizeOnRelease = useCallback(async (): Promise<void> => {
    if (!activeRef.current) return;
    activeRef.current = false;
    // A press from here until the text has gone out is refused. Starting would
    // drop this utterance's sink, and the erase with it, and the reset below
    // would land on the new session.
    finalizingRef.current = true;
    try {
      // Trailing-capture buffer: keep the mic open a beat so the tail of the last
      // word (still being voiced as the user releases) is captured instead of
      // clipped. Frames keep streaming during the window; the drain barrier in
      // `stop` then decodes the COMPLETE utterance.
      const bufferMs = optionsRef.current.releaseBufferMs;
      if (bufferMs > 0 && captureRef.current) {
        await new Promise<void>((resolve) => setTimeout(resolve, bufferMs));
      }
      stopCapture();
      const { dictationSessionId } = useDictationStore.getState();
      if (!dictationSessionId) {
        cleanupSubscriptions();
        useDictationStore.getState().reset();
        return;
      }
      useDictationStore.getState().setFinalizing();
      let finalText: string;
      try {
        // Pass the sent-frame count so finalize drains the tail before decoding.
        // With no refinement pass, or one that fell back, the committed text is
        // the live model's. The Zipformer's is all caps, so main asks for the
        // preview's casing; `toPreviewCase` leaves a refined final unchanged.
        const stoppedText = await window.electronAPI.dictation.stop(dictationSessionId, framesSentRef.current);
        finalText = sentenceCaseFinalRef.current ? toPreviewCase(stoppedText) : stoppedText;
      } catch (error) {
        // The dictation engine runs in its own process (DESKTOP-X), so a
        // native fault there no longer takes the whole app down with it - but
        // the utterance itself is still lost. Surface it rather than silently
        // committing nothing, mirroring the mic-permission-denied path above:
        // cleanup, setError, return (no reset - the error stays visible).
        cleanupSubscriptions();
        // The reason is the engine's own text and stays as written.
        const reason = error instanceof Error ? rejectionMessage(error) : null;
        useDictationStore.getState().setError(
          reason !== null ? i18n._(msg`Dictation failed: ${{ reason }}`) : i18n._(msg`Dictation failed.`),
        );
        return;
      }
      useDictationStore.setState({ finalText });

      // Voice command: a standalone "scratch that" / "clear" discards everything.
      if (isClearCommand(finalText)) {
        await clearDictation();
        return;
      }

      const isLive = optionsRef.current.experience === 'live';
      if (isLive) {
        // Replace the live preview with the refined text and, when auto-submit is
        // on, commit it. What "commit" means is the sink's business: for a terminal
        // it is the main-process paste engine, which presses Enter as a SEPARATE,
        // settled, verified keystroke (a \r appended to a liveWrite does not
        // submit - the TUI reads an Enter in the same write with stale state); for
        // an input it is an Enter on the field itself.
        sinkRef.current?.submit(sanitizeInline(finalText), optionsRef.current.autoSubmit);
        cleanupSubscriptions();
        useDictationStore.getState().reset();
        return;
      }
    } finally {
      finalizingRef.current = false;
    }
  }, [cleanupSubscriptions, clearDictation, stopCapture]);

  /** Leave a line in the app log for each press and how each hold ended, since
   *  neither shows up anywhere else a report could be read from. Carries no text. */
  const traceHold = useCallback((phase: 'press' | 'end' | 'refused', reason: DictationHoldEndReason | null, buttons: number | null): void => {
    const startedAt = holdStartedAtRef.current;
    window.electronAPI.dictation.holdTrace({
      phase,
      reason,
      heldMs: phase === 'end' && startedAt !== null ? Math.round(performance.now() - startedAt) : null,
      buttons,
      targetKind: phase === 'end' ? useDictationStore.getState().targetKind : null,
    });
  }, []);

  /** Every way a hold ends but a navigation tap comes through here, so the end
   *  is recorded and a later release finds nothing left to read as a tap. */
  const endHold = useCallback((reason: DictationHoldEndReason, buttons: number | null): void => {
    if (!activeRef.current) return;
    pressedAtRef.current = null;
    guestPressedAtRef.current = null;
    closeTapWindow();
    traceHold('end', reason, buttons);
    holdStartedAtRef.current = null;
    void finalizeOnRelease();
  }, [closeTapWindow, finalizeOnRelease, traceHold]);

  /**
   * Move a hold that is already recording to a text field, for a person who
   * started speaking and then began drawing on a Browser pane: the words belong
   * with the strokes. What was typed at the old target is erased, and the
   * current partial is written at the new one.
   *
   * Only a hold the engine has started and that has somewhere to write. A start
   * still in flight builds its target as it finishes, and a refused hold (a
   * password field) writes nowhere and must not start now.
   */
  const moveToInput = useCallback((element: HTMLInputElement): void => {
    if (!activeRef.current) return;
    const state = useDictationStore.getState();
    if (state.status !== 'recording' || state.refusal !== null) return;
    if (state.targetElement === element) return;
    sinkRef.current?.clear();
    sinkRef.current = createDictationSink({ kind: 'input', element }, {
      // Never called: an input is written in this renderer, with no paste to guard.
      onSubmitStarted: () => {},
      onSubmitSettled: () => {},
    });
    useDictationStore.setState({
      targetKind: 'input',
      targetSessionId: null,
      targetElement: element,
      contentEditableElement: null,
      guestAnchor: null,
      willSubmit: optionsRef.current.autoSubmit && mayAutoSubmit(element),
    });
    if (state.partialText.length > 0) sinkRef.current?.write(sanitizeInline(state.partialText));
  }, []);

  /**
   * Take a recording hold OFF a text field that is about to unmount, leaving
   * what was typed and erasing what the hold wrote. The hold keeps recording
   * with nowhere to write until `moveToInput` names its next field, which
   * writes the current partial there. A Browser pane uses it when its single
   * note row becomes the first annotation's note: the typed text moves with
   * the annotation, and the spoken text follows the hold, so neither is lost
   * and neither is written twice. Answers whether the hold was on `element`.
   */
  const detachInput = useCallback((element: HTMLInputElement): boolean => {
    if (!activeRef.current) return false;
    const state = useDictationStore.getState();
    if (state.status !== 'recording' || state.targetElement !== element) return false;
    sinkRef.current?.clear();
    sinkRef.current = null;
    useDictationStore.setState({ targetElement: null });
    return true;
  }, []);

  // Wire the surface buttons to this instance.
  useEffect(() => {
    dictationPopupActions.commit = () => {
      void commitFinal();
    };
    dictationPopupActions.clear = () => {
      void clearDictation();
    };
    dictationPopupActions.cancel = () => {
      void cancelDictation();
    };
    dictationPopupActions.moveToInput = moveToInput;
    dictationPopupActions.detachInput = detachInput;
    return () => {
      dictationPopupActions.commit = () => undefined;
      dictationPopupActions.clear = () => undefined;
      dictationPopupActions.cancel = () => undefined;
      dictationPopupActions.moveToInput = () => undefined;
      dictationPopupActions.detachInput = () => false;
    };
  }, [commitFinal, clearDictation, cancelDictation, moveToInput, detachInput]);

  // Surface first-use model download progress in the popup. `done` clears it.
  useEffect(() => {
    if (!enabled) return;
    return window.electronAPI.dictation.onModelProgress((progress) => {
      useDictationStore.getState().setModelProgress(progress.status === 'done' ? null : progress);
    });
  }, [enabled]);

  // Pre-load the engine so the FIRST push-to-talk is instant: the model load
  // (a 0.6B model takes seconds) happens ahead of the press, not
  // during it. Re-warm whenever the engine / model selection changes so the warm
  // engine always matches the current choice, and release the warm engines when
  // dictation is turned off. Debounced so rapid setting changes do not thrash the
  // loader; the main-process warm cache keeps the previous model too, so an A/B
  // switch back to it stays instant.
  //
  // Nothing is sent until the first config fetch lands. A fresh renderer (a
  // reload, in dev or production) mounts on DEFAULT_CONFIG, where dictation is
  // off, and this effect runs before App's loadConfig() resolves. Sending that
  // `prewarm(null)` killed the warm worker on every reload, so the real config
  // a moment later paid a full model load. Gated on `configLoaded`, never on
  // `loading`, which the HMR re-sync flips and would re-run the warm.
  //
  // The main window alone warms. Every window reads the same global config, and
  // each `prewarm` in main is a full pass that supersedes the one before, so a
  // pop-out opening would re-run it for an engine that is already warm.
  useEffect(() => {
    if (!configLoaded) return;
    if (isPopOutWindow()) return;
    if (!enabled) {
      window.electronAPI.dictation.prewarm(null);
      return;
    }
    const timer = setTimeout(() => {
      window.electronAPI.dictation.prewarm({ engineMode, modelId, liveModelId, mode, language });
    }, 300);
    return () => clearTimeout(timer);
  }, [configLoaded, enabled, engineMode, modelId, liveModelId, mode, language]);

  /**
   * Start, and never fail SILENTLY.
   *
   * `startDictation` runs its guards, resolves the target, and wires its
   * subscriptions before its own try/catch begins, so anything thrown in that
   * region escapes - and `void` then swallows it. The result is push-to-talk
   * that does nothing at all: no chip, no error, no recording. That is
   * indistinguishable from a dead hotkey, and it cost a full debugging session
   * to tell apart once. An unexpected throw now says so and releases the latch,
   * so the next press can still work.
   */
  const startDictationSafely = useCallback((): void => {
    void startDictation().catch((error: unknown) => {
      activeRef.current = false;
      // The reason is the error's own text and stays as written.
      const reason = error instanceof Error ? rejectionMessage(error) : null;
      useDictationStore.getState().setError(
        reason !== null
          ? i18n._(msg`Dictation could not start: ${{ reason }}`)
          : i18n._(msg`Dictation could not start.`),
      );
    });
  }, [startDictation]);

  /** A press, from the window or a guest. Reports whether it starts a hold, which
   *  is the only kind a later release may read as a navigation tap. */
  const handlePress = useCallback(({ repeat, recoveryReason, buttons }: {
    /** A keyboard auto-repeat, which never starts or ends a hold. */
    repeat: boolean;
    /** How this press ends a hold whose release was missed. */
    recoveryReason: DictationHoldEndReason;
    /** The pointer event's bitmask, or null for a key or a guest report. */
    buttons: number | null;
  }): boolean => {
    const decision = decidePress({ active: activeRef.current, finalizing: finalizingRef.current, repeat });
    if (decision === 'finish') endHold(recoveryReason, buttons);
    if (decision === 'ignore' && !repeat) traceHold('refused', null, buttons);
    if (decision !== 'start') return false;
    holdStartedAtRef.current = performance.now();
    traceHold('press', null, buttons);
    return true;
  }, [endHold, traceHold]);

  // Press half (keydown / pointerdown, or pointermove for a press with another
  // button down) via the central registry. A mouse press is not canceled: that
  // would suppress every compat mouse event until the last button lifts, and a
  // click or stroke during a hold needs them. The bound button's own mouse events
  // are stopped below instead.
  useKeybinding(
    ACTION_ID,
    (event) => {
      const repeat = 'repeat' in event && event.repeat;
      const buttons = 'buttons' in event ? event.buttons : null;
      if (!handlePress({ repeat, recoveryReason: 'second-press', buttons })) return;
      pressedAtRef.current = event.timeStamp;
      // Only a mouse press can be a back tap. A key shows its chip at once.
      if (combo && isMouseCombo(combo)) openTapWindow();
      else closeTapWindow();
      startDictationSafely();
    },
    { enabled, capture: true, preventDefault: !combo || !isMouseCombo(combo), stopPropagation: true, chordedPress: true },
  );

  /**
   * A press too short to be a hold: cancel the dictation it optimistically
   * started, with nothing shown and nothing typed, and take one back (or
   * forward) step instead (`navigateFromMouse`): the Browser pane under the
   * pointer, else the page's own back.
   *
   * Returns whether it handled the release, so the normal finalize path knows to
   * stand down. Only a MOUSE combo reaches it. A tap with nowhere to go still
   * cancels: a press that short holds no words, so finalizing it would only send
   * an empty dictation. `direction` is null for a bound button that is neither
   * Back nor Forward (Mouse:Middle), whose tap cancels and goes nowhere.
   */
  const handleNavigationTap = useCallback((direction: NavigationMouseButton | null, releasedAt: number): boolean => {
    const pressedAt = pressedAtRef.current;
    pressedAtRef.current = null;
    if (pressedAt === null || releasedAt - pressedAt >= NAVIGATION_TAP_MS) return false;
    // Cancel BEFORE navigating, so the engine session is torn down rather than
    // left recording into a page that just changed.
    traceHold('end', 'navigation-tap', null);
    void cancelDictation();
    if (direction) navigateFromMouse(resolveBrowserNavigationTarget(), direction);
    return true;
  }, [cancelDictation, traceHold]);

  /**
   * Mouse back / forward pressed inside a Browser pane's guest page, for a button
   * push-to-talk holds.
   *
   * These arrive over IPC rather than as DOM events, because a guest consumes
   * the mouse outright: measured on a live guest, one real back press produced
   * 31 events inside the page and ZERO on the host window. So while the page has
   * focus, the window listeners are blind and this is the only path. Main
   * reports a true down/up PAIR, which is what lets a hold stay a hold.
   *
   * Gated on the user's ACTUAL binding: someone who rebound push-to-talk to a key
   * must not have the back button start dictating at them. A button push-to-talk
   * does not hold is `useBrowserMouseNavigation`'s, which navigates on release.
   */
  useEffect(() => {
    if (!enabled) return;
    const subscribe = window.electronAPI?.browser?.onGuestMouseButton;
    if (!subscribe) return;
    return subscribe((event) => {
      const boundToThisButton = event.button === 'back' ? boundToMouseBack : boundToMouseForward;
      if (!boundToThisButton) return;

      if (event.phase === 'down') {
        if (!handlePress({ repeat: false, recoveryReason: 'guest-second-press', buttons: null })) return;
        guestPressedAtRef.current = event.at;
        openTapWindow();
        startDictationSafely();
        return;
      }

      // Release: the same tap-vs-hold arbitration as the window path, so a hold
      // dictates and a tap navigates.
      // A second press may already have finished this hold, and its release is
      // not a tap: it must not navigate the page out from under the user.
      if (!activeRef.current) return;
      const pressedAt = guestPressedAtRef.current;
      guestPressedAtRef.current = null;
      const wasTap = pressedAt !== null && event.at - pressedAt < NAVIGATION_TAP_MS;
      if (wasTap) {
        traceHold('end', 'navigation-tap', null);
        void cancelDictation();
        navigateFromMouse(resolveBrowserNavigationTargetForGuest(event.webContentsId), event.button);
        return;
      }
      endHold('guest-up', null);
    });
  }, [enabled, boundToMouseBack, boundToMouseForward, startDictationSafely, handlePress, endHold, cancelDictation, traceHold, openTapWindow]);

  // The OS window lost focus, so a release can land anywhere and tell nobody.
  // From main, not the DOM: `window` blur also fires when a click moves focus into
  // a Browser pane guest, which must never end a hold.
  useEffect(() => {
    if (!enabled) return;
    return window.electronAPI.dictation.onWindowBlur(() => endHold('window-blur', null));
  }, [enabled, endHold]);

  // Release half is hand-wired because useKeybinding only fires on the press.
  // This capture-phase paired listener reads the SAME effective combo. This is
  // the documented keybindings-registry hold-semantics exception (like the
  // xterm clipboard and BaseDialog Escape hand-wired handlers).
  useEffect(() => {
    if (!enabled || !combo) return;
    if (isMouseCombo(combo)) {
      // A mouse TAP takes a step (`navigateFromMouse`), not dictation. The
      // direction is read from the BOUND button, not assumed: a chord holding
      // both resolves to Back, matching what that button means everywhere else.
      // A bound button that is neither (Mouse:Middle) has no direction.
      const tapDirection: NavigationMouseButton | null = boundToMouseBack
        ? 'back'
        : boundToMouseForward ? 'forward' : null;
      const onPointer = (event: PointerEvent): void => {
        if (isRebindCaptureActive()) return;
        if (!activeRef.current) return;
        const holdEnd = holdEndFromPointer(event, combo);
        if (!holdEnd) return;
        // Only the bound button's own lift is kept from the page: anything else
        // ending the hold is a click or a stroke of the user's that must land.
        if (holdEnd.consume) {
          event.preventDefault();
          event.stopPropagation();
        }
        if (holdEnd.mayNavigate && handleNavigationTap(tapDirection, event.timeStamp)) return;
        endHold(holdEnd.reason, event.buttons);
      };
      const eventTypes = ['pointerup', 'pointermove', 'pointercancel'] as const;
      for (const eventType of eventTypes) window.addEventListener(eventType, onPointer, true);
      return () => {
        for (const eventType of eventTypes) window.removeEventListener(eventType, onPointer, true);
      };
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (isRebindCaptureActive()) return;
      if (!activeRef.current) return;
      if (!matchesCombo(event, combo)) return;
      event.preventDefault();
      event.stopPropagation();
      endHold('released', null);
    };
    window.addEventListener('keyup', onKeyUp, true);
    return () => window.removeEventListener('keyup', onKeyUp, true);
  }, [enabled, combo, boundToMouseBack, boundToMouseForward, endHold, handleNavigationTap]);

  // The bound button's own mouse events stop here, so it never reaches xterm (a
  // report to the agent) or moves focus. They are stopped by name rather than by
  // canceling the press, which would take every other button's with them. The
  // same keybindings-registry exception as the release half: `useKeybinding` fires
  // on the press and cannot stop the compat `mousedown` and `mouseup` that follow.
  useEffect(() => {
    if (!enabled || !combo || !isMouseCombo(combo)) return;
    const onMouse = (event: MouseEvent): void => {
      if (isRebindCaptureActive()) return;
      if (!isMouseComboButton(event.button, combo)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('mousedown', onMouse, true);
    window.addEventListener('mouseup', onMouse, true);
    return () => {
      window.removeEventListener('mousedown', onMouse, true);
      window.removeEventListener('mouseup', onMouse, true);
    };
  }, [enabled, combo]);

  // Tear down any in-flight session when dictation is turned off.
  useEffect(() => {
    if (enabled) return;
    // activity-state-ok: the dictation store's own status enum, not ActivityState
    if (activeRef.current || useDictationStore.getState().status !== 'idle') {
      void cancelDictation();
    }
  }, [enabled, cancelDictation]);

  // Drop subscriptions and any live capture on unmount.
  useEffect(
    () => () => {
      // Signal any in-flight startDictation (awaiting startAudioCapture) that the
      // mount is gone, so its post-await guard tears the capture down instead of
      // orphaning the AudioContext + MediaStream (a stuck-on mic after a remount).
      activeRef.current = false;
      closeTapWindow();
      stopCapture();
      cleanupSubscriptions();
      // The store OUTLIVES this hook: it is pinned in `import.meta.hot.data`, so
      // a Fast Refresh remount of `DictationHost` (which is where this hook is
      // called, and the boundary every non-component module in this graph
      // propagates up to) gives a fresh `activeRef` a store still reading
      // `recording`. Release then hits `if (!activeRef.current) return` and does
      // nothing, so the chip is stuck for the rest of the dev session and its
      // rAF loop keeps measuring every frame. Reconcile the two rather than
      // leave the orphan.
      const { status, dictationSessionId } = useDictationStore.getState();
      // activity-state-ok: the dictation store's own status enum, not ActivityState
      if (status === 'idle') return;
      if (dictationSessionId) {
        void window.electronAPI.dictation.cancel(dictationSessionId).catch(() => undefined);
      }
      useDictationStore.getState().reset();
    },
    [cleanupSubscriptions, closeTapWindow, stopCapture],
  );
}
