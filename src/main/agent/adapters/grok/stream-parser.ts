import { stripAnsiControlCodes } from '../../../../shared/ansi-strip';
import {
  type SessionUsage,
  type SessionUsagePatch,
  type StreamOutputParser,
} from '../../../../shared/types';
import { grokModelIdFromDisplayName } from './session-history-parser';

/**
 * Grok 2.x unified paints Cursor's agent-host status bar as
 * `Grok 4.6 · 7.8%`. Interactive Skip Approvals prints no stream-json, and
 * an SSH session's `updates.jsonl` reader stays off, so this is the live
 * percent and the live model the card can read. The parser emits no
 * events: hooks own ToolStart/ToolEnd, and a second emitter would
 * double-count. The separator is the middle dot (U+00B7), written as an
 * escape so a re-save in another code page cannot change it. `7.8s` tool
 * timings and `12 output lines hidden · ctrl+o` do not match, and neither
 * does a `•` list bullet in the agent's own answer (`• 50% of tests pass`).
 */
const TUI_OCCUPANCY = /·\s*(\d+(?:\.\d+)?)\s*%/g;

/** Tail of stripped TUI text kept across chunks so `Grok 4.6 · 7.8%` can straddle a flush. */
const TUI_TAIL = 64;

/** Cap on a TUI model name. Display names are short (`Grok 4.6 High`). */
const TUI_MODEL_MAX_CHARS = 48;

/** Cap on tokens collected walking left from `· 7.8%`. */
const TUI_MODEL_MAX_TOKENS = 5;

interface TuiStatus {
  percent: number;
  model: string | null;
}

/**
 * Occupancy and live model from Grok 2.x unified's interactive status bar.
 * One instance per session (`GrokAdapter.runtime.streamOutput.createParser()`).
 * A take-back feeds the current screen through a fresh instance
 * (`usageFromOutput`).
 */
export class GrokTuiParser implements StreamOutputParser {
  /** Last TUI percent emitted, to skip identical redraws. */
  private lastTuiPercent: number | null = null;
  /** Last TUI model emitted with occupancy, to skip identical redraws and to catch a mid-session switch. */
  private lastTuiModel: string | null = null;
  /** Trailing stripped TUI text, so occupancy can straddle a ConPTY flush. */
  private tuiTail = '';
  /** True once `tuiTail` was cut to its cap, so its first token may be a word's end. */
  private tuiTailCut = false;

  parseTelemetry(data: string): { usage?: SessionUsagePatch } | null {
    const tuiStatus = this.readTuiStatus(data);
    if (!tuiStatus) return null;
    return {
      usage: {
        contextWindow: { usedPercentage: tuiStatus.percent },
        ...(tuiStatus.model ? { model: reportedGrokTuiModel(tuiStatus.model) } : {}),
      },
    };
  }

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
   * left (`rok 4.6`) and replaced the real one.
   */
  private readTuiStatus(data: string): TuiStatus | null {
    const carried = this.tuiTail;
    const carriedWasCut = this.tuiTailCut;
    const scan = carried + stripAnsiControlCodes(data);
    if (scan.length > TUI_TAIL) {
      this.tuiTail = scan.slice(scan.length - TUI_TAIL);
      this.tuiTailCut = true;
    } else {
      this.tuiTail = scan;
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
    if (latestPercent === this.lastTuiPercent && model === this.lastTuiModel) return null;
    this.lastTuiPercent = latestPercent;
    this.lastTuiModel = model;
    return { percent: latestPercent, model };
  }
}

function reportedGrokTuiModel(displayName: string): SessionUsage['model'] {
  const id = grokModelIdFromDisplayName(displayName) ?? displayName;
  return { id, displayName, reportedByAgent: true };
}

/**
 * Display name immediately before `· 7.8%` (at `matchStart` in `scan`) on the
 * same line. Walks left at most five tokens so `done. Grok 4.6 · 7.8%`
 * keeps `Grok 4.6` and a glued conversation line does not become the
 * whole prefix.
 */
function readTuiModelName(scan: string, matchStart: number, scanStartCut: boolean): string | null {
  const lineStart = Math.max(scan.lastIndexOf('\n', matchStart - 1), scan.lastIndexOf('\r', matchStart - 1)) + 1;
  const lastLine = scan.slice(lineStart, matchStart);
  const tokens = lastLine.trim().split(/\s+/).filter((token) => token.length > 0);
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
  if (token.endsWith('.')) return false;
  return /^[A-Za-z][A-Za-z0-9.+()-]*$/.test(token);
}
