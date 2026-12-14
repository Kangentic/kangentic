import { stripAnsiControlCodes } from '../../../shared/terminal/ansi-strip';

/**
 * Occupancy and the live model from an agent-host TUI status bar, the line
 * Cursor's CLI and Grok Build 2.x paint as `Composer 2.5 · 7.8%` or
 * `Grok 4.6 · 7.8%` (recorded for Cursor: `Auto · 9.2% · 1 file edited`, in
 * tests/captures/fixtures/demo/contoso-web-cursor-integration.json).
 * The separator is the middle dot (U+00B7), written as an escape so a re-save
 * in another code page cannot change it. `7.8s` tool timings and
 * `12 output lines hidden · ctrl+o` do not match, and neither does a `•` list
 * bullet in the agent's own answer (`• 50% of tests pass`).
 */
const TUI_OCCUPANCY = /\u00b7\s*(\d+(?:\.\d+)?)\s*%/g;

/** Tail of stripped TUI text kept across chunks so `Composer 2.5 · 7.8%` can straddle a flush. */
const TUI_TAIL = 64;

/** Cap on a TUI model name. Display names are short (`Grok 4.6 High`). */
const TUI_MODEL_MAX_CHARS = 48;

/** Cap on tokens collected walking left from `· 7.8%`. */
const TUI_MODEL_MAX_TOKENS = 5;

export interface TuiStatus {
  percent: number;
  model: string | null;
}

/**
 * Reads the status bar out of a session's PTY chunks. One instance per
 * session: it carries a tail across chunks and skips identical redraws.
 * The adapter's own stream parser owns the instance and maps the model name
 * to its id.
 */
export class TuiStatusBarReader {
  /** Last percent returned, to skip identical redraws. */
  private lastPercent: number | null = null;
  /** Last model returned with occupancy, to skip identical redraws and to catch a mid-session switch. */
  private lastModel: string | null = null;
  /** Trailing stripped TUI text, so occupancy can straddle a ConPTY flush. */
  private tail = '';
  /** True once `tail` was cut to its cap, so its first token may be a word's end. */
  private tailCut = false;

  /**
   * Occupancy and live model from the interactive status bar. Returns null
   * when this chunk has no new status (nothing matched, or the same percent
   * and model as last time). Uses the LAST occupancy match so a tail that
   * still holds the previous `· 7.8%` cannot hide a later `· 9.1%` on the
   * same scan.
   *
   * A match wholly inside the carried tail was read on the scan that brought
   * it, with more of its line in front. It is skipped: read again, with each
   * later chunk cutting the tail further, its model came back cut from the
   * left (`poser 2.5`) and replaced the real one.
   *
   * Escapes are stripped with whitespace kept. `stripAnsiEscapes` trims each
   * line's trailing spaces, and a chunk's end counts as a line end, so a flush
   * between `Composer ` and `2.5 · 7.8%` read as `Composer2.5`: a name with no
   * space, which the picker then kept as a model id `--model` rejects.
   */
  read(data: string): TuiStatus | null {
    const carried = this.tail;
    const carriedWasCut = this.tailCut;
    const scan = carried + stripAnsiControlCodes(data);
    if (scan.length > TUI_TAIL) {
      this.tail = scan.slice(scan.length - TUI_TAIL);
      this.tailCut = true;
    } else {
      this.tail = scan;
    }
    let latestPercent: number | null = null;
    let latestMatchStart = 0;
    for (const match of scan.matchAll(TUI_OCCUPANCY)) {
      const matchStart = match.index ?? 0;
      if (matchStart + match[0].length <= carried.length) continue;
      const percent = Number.parseFloat(match[1]);
      if (!Number.isFinite(percent) || percent < 0) continue;
      latestPercent = Math.min(100, percent);
      latestMatchStart = matchStart;
    }
    if (latestPercent === null) return null;
    const model = readTuiModelName(scan, latestMatchStart, carriedWasCut);
    if (latestPercent === this.lastPercent && model === this.lastModel) return null;
    this.lastPercent = latestPercent;
    this.lastModel = model;
    return { percent: latestPercent, model };
  }
}

/**
 * Display name immediately before `· 7.8%` (at `matchStart` in `scan`) on the
 * same line. Walks left at most five tokens so `done. Composer 2.5 · 7.8%`
 * keeps `Composer 2.5` and a glued conversation line does not become the
 * whole prefix. No model table: a token is letters, digits, dots, plus,
 * parens, or hyphens, or a version number (`2.5`). The leftmost token must
 * start with a letter. When the walk takes every token back to the start of
 * a scan that begins at a cut (`scanStartCut`), the first token may be the end
 * of a word, so no name is read. `trailingNoise` drops a word the bar paints
 * between the name and the separator before the walk (Grok's effort,
 * `Grok 4.6 (high) · always-approve`).
 */
export function readTuiModelName(
  scan: string,
  matchStart: number,
  scanStartCut: boolean,
  trailingNoise?: RegExp,
): string | null {
  // A carriage return starts a line too: the escapes were stripped without
  // the line-ending normalization.
  const lineStart = Math.max(scan.lastIndexOf('\n', matchStart - 1), scan.lastIndexOf('\r', matchStart - 1)) + 1;
  const trimmedLine = scan.slice(lineStart, matchStart).trim();
  const lastLine = trailingNoise ? trimmedLine.replace(trailingNoise, '') : trimmedLine;
  const tokens = lastLine.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  const collected: string[] = [];
  for (
    let tokenIndex = tokens.length - 1;
    tokenIndex >= 0 && collected.length < TUI_MODEL_MAX_TOKENS;
    tokenIndex--
  ) {
    const token = tokens[tokenIndex];
    if (!isTuiModelToken(token)) break;
    collected.unshift(token);
  }
  if (collected.length === 0 || !/^[A-Za-z]/.test(collected[0])) return null;
  if (scanStartCut && lineStart === 0 && collected.length === tokens.length) return null;
  const name = collected.join(' ');
  if (name.length > TUI_MODEL_MAX_CHARS) return null;
  return name;
}

function isTuiModelToken(token: string): boolean {
  if (/^\d+(?:\.\d+)?$/.test(token)) return true;
  // A trailing `.` is sentence punctuation (`done.`), not part of a name.
  // Dots inside a token stay (`GPT-5.4`).
  if (token.endsWith('.')) return false;
  return /^[A-Za-z][A-Za-z0-9.+()-]*$/.test(token);
}
