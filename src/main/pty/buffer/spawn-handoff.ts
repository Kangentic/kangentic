/**
 * Where a fresh session's shell ends and its launched command begins: the shell's own clear,
 * typed in front of every agent command. Kept apart from `pty-buffer-manager.ts`, which loads the
 * headless terminal, so the launch classifier (`launch-output-class.ts`) can find the handoff in
 * the output it reads without it.
 */

/**
 * At least three blank rows in a row, as Windows 10's ConPTY draws a clear.
 * The one definition of a run: the handoff's blank repaint below and the
 * launch report's `row_erases` both build on it. Global, for `matchAll`.
 */
const BLANK_ROW_RUN = /(?:\x1b\[K\r\n){3,}/g;

/**
 * The shell's own clear at the spawn handoff, in each shape it reaches the
 * stream. Every agent spawn types the shell's clear in front of the agent
 * command (`buildSpawnClearPrelude`). Windows 11's ConPTY renders Clear-Host
 * (Windows PowerShell 5.1, pwsh 7.6) and cmd's `cls` as line erases plus
 * erase-scrollback (\x1b[3J) with NO \x1b[2J. A POSIX `clear` sends
 * \x1b[2J\x1b[3J, and a terminfo without E3 sends the \x1b[2J alone. The first
 * one preceded by printable output is the handoff; ConPTY's own escape-only
 * startup \x1b[2J never qualifies.
 *
 * Windows 10's inbox ConPTY (measured with
 * `scripts/probe-conpty-handoff-shape.js`: all three shells on 10.0.19044, cmd
 * and 5.1 on 10.0.19045, pwsh 7 there unmeasured) sends neither escape. Their
 * clears arrive as a blank repaint, `\x1b[K\r\n` on every row but the
 * last and then `\x1b[K\x1b[H`. So that shape counts too, as at least three
 * blank rows with nothing between them, ending with the cursor sent home. The
 * home is what sets it apart from a shell's own redraw. Until the typed line
 * runs, the cursor sits after the prompt, and a repaint that keeps the prompt
 * or leaves the cursor anywhere else ends on a positioned `\x1b[<row>;<col>H`.
 * The same host also keeps \x1b[?1049h to itself and draws the alt screen as
 * this repaint, so a fullscreen agent's entry looks the same. It comes after
 * the handoff, where it changes nothing.
 *
 * The pre-TUI strip (`pty-buffer-manager.ts`), `AgentOutputTracker` and the
 * launch classifier all find the handoff through findSpawnHandoffClear, so the
 * byte replay, the parsed grid, the launch overlay and the launch report agree
 * on where the shell ends. Global, for `matchAll`. The lookbehind starts a
 * blank repaint only at the first row of its run: without it, a long run with
 * no home was retried from every row, and 13,000 rows took 68 ms to reject.
 *
 * Known misses:
 * - No consumer carries a row run across chunks. The recorded Windows 10
 *   streams split the home from the run, never the run itself. A read that
 *   leaves fewer than three rows in the piece that holds the home leaves that
 *   launch on the ceiling, as every Windows 10 launch was before this shape
 *   (pinned in `spawn-handoff-win10.test.ts`). Carrying the run in the tracker
 *   alone would let the overlay and the strip disagree.
 * - A terminfo whose clear is cursor-home plus erase-below (\x1b[H\x1b[J, as
 *   TERM=screen sends) has no shape here, so a dev build launched from GNU
 *   screen never sees the handoff. Its launch overlay lifts on the alt screen,
 *   the SessionStart hook or the ceiling instead. That pair is left out on
 *   purpose. It is plain cursor-home plus erase-below, no shell's redraws
 *   before the typed command runs were measured free of it, and a match there
 *   would stamp this strip on the prompt for every user.
 */
const SPAWN_HANDOFF_CLEAR = new RegExp(
  String.raw`\x1b\[[23]J|(?<!\x1b\[K\r\n)` + BLANK_ROW_RUN.source + String.raw`\x1b\[K\x1b\[H`,
  'g',
);

/**
 * nF escapes such as the charset designation `\x1b(B` that `sgr0` emits, and that
 * Claude writes as it leaves. `stripAnsiSequences` and `stripAnsiEscapes` cut them
 * short (`\x1b(` alone), leaving a `B` as text, so the readers that need the text
 * after one drop it first: `AgentOutputTracker`, and the launch classifier, where
 * it would sit in front of the shell's next prompt. Global, for `replace`.
 */
export const DESIGNATION_ESCAPE = /\x1b[\x20-\x2f]+[\x30-\x7e]/g;

/**
 * Best-effort removal of escape/control sequences so the pre-TUI strip can
 * ask "has any PRINTABLE output preceded this clear?". ConPTY opens every
 * stream with its own \x1b[2J inside a run of pure escape sequences
 * (\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J...), so keying the strip on the
 * bare first clear consumed the one-shot trigger before the shell had
 * printed anything - the wipe fired on an empty scrollback and the REAL
 * TUI-takeover clear passed unstripped. Over-stripping here is safe (a
 * missed trigger stays armed for the next clear; TUIs repaint); counting
 * escape payloads as printable is not (it re-creates the ConPTY bug), so
 * string-type sequences (OSC window titles carry paths; DCS/APC/PM/SOS
 * likewise) are removed whole, terminator OPTIONAL so a sequence split at a
 * chunk boundary still cannot leak its payload. That split tolerance is why
 * this does not reuse shared/terminal/ansi-strip.ts's stripAnsiControlCodes: that
 * stripper requires the terminator (correct for its transcript consumers,
 * which see whole strings), and an unterminated tail there would leak here.
 * CSI uses the full ECMA-48 byte ranges (params 0x30-0x3f, intermediates
 * 0x20-0x2f, final 0x40-0x7e) so DECSCUSR's `\x1b[2 q` or a colon SGR cannot
 * shed printable-looking residue, and an unterminated CSI at the very end of
 * the chunk is dropped whole for the same split-tolerance reason.
 * `AgentOutputTracker` strips with it too, so the two read a chunk alike.
 */
export function stripAnsiSequences(text: string): string {
  return text
    .replace(/\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
    .replace(/\x1b\[[\x20-\x3f]*$/, '')
    .replace(/\x1b[\s\S]/g, '')
    .replace(/[\r\n\x00-\x1f]/g, '');
}

/** Whether any printable output survives stripAnsiSequences. */
export function hasPrintableOutput(text: string): boolean {
  return stripAnsiSequences(text).length > 0;
}

/**
 * The spawn handoff in `text`: the first SPAWN_HANDOFF_CLEAR with printable
 * output before it (or anywhere, once `printableSeen` says an earlier chunk had
 * some), or null. Scans FORWARD past a clear with nothing printable before it,
 * so a chunk that holds ConPTY's escape-only startup clear and the real one
 * still finds the latter. The pre-TUI strip, `AgentOutputTracker` and the
 * launch classifier all call this, so they cannot disagree on which clear ends
 * the shell.
 */
export function findSpawnHandoffClear(
  text: string,
  printableSeen: boolean,
): { index: number; length: number } | null {
  for (const match of text.matchAll(SPAWN_HANDOFF_CLEAR)) {
    if (printableSeen || hasPrintableOutput(text.slice(0, match.index))) {
      return { index: match.index, length: match[0].length };
    }
  }
  return null;
}

/** The launch report's `clear_shape` tag, a fixed word. */
export type SpawnClearShape = 'ed2' | 'ed3' | 'blank_repaint' | 'row_erases' | 'none';

/**
 * Which clear a launch's output shows: the shape `findSpawnHandoffClear` took
 * (`ed2`, `ed3`, `blank_repaint`), `row_erases` for a run of blank rows after
 * printable output that no shape takes, or `none`. Sentry DESKTOP-2J's
 * launches said the handoff never came, and nothing said what came instead.
 * Windows 10 sent its clear as rows of erases, which `row_erases` would have
 * named.
 */
export function spawnClearShapeOf(text: string): SpawnClearShape {
  const handoff = findSpawnHandoffClear(text, false);
  if (handoff) {
    const clearStart = text.slice(handoff.index, handoff.index + 4);
    if (clearStart === '\x1b[2J') return 'ed2';
    if (clearStart === '\x1b[3J') return 'ed3';
    return 'blank_repaint';
  }
  for (const run of text.matchAll(BLANK_ROW_RUN)) {
    if (hasPrintableOutput(text.slice(0, run.index))) return 'row_erases';
  }
  return 'none';
}
