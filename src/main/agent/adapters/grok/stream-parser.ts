import { stripAnsiControlCodes } from '../../../../shared/ansi-strip';
import {
  type SessionUsage,
  type SessionUsagePatch,
  type StreamOutputParser,
} from '../../../../shared/types';
import { grokModelIdFromDisplayName } from './session-history-parser';

/**
 * Grok 2.x unified paints occupancy as a compact fraction in the header
 * (`17k / 256k`, measured on a live SSH session) and the model on the
 * footer (`Grok 4.6 (high) · always-approve`). Some earlier paints used
 * Cursor's `Grok 4.6 · 7.8%`. Interactive Skip Approvals prints no
 * stream-json, and an SSH session's `updates.jsonl` reader stays off, so
 * this is the live percent and the live model the card can read. The
 * parser emits no events: hooks own ToolStart/ToolEnd, and a second
 * emitter would double-count. The separator is the middle dot (U+00B7),
 * written as an escape so a re-save in another code page cannot change
 * it. `7.8s` tool timings and a `•` list bullet in the agent's own
 * answer (`• 50% of tests pass`) do not match.
 */
const TUI_PERCENT = /\u00b7\s*(\d+(?:\.\d+)?)\s*%/g;

/**
 * Compact token fraction the 2.x unified header paints. `k` is 1,000 and
 * `m` is 1,000,000. A window below 32k is conversation text (`3k / 5k`),
 * not a context bar.
 */
const TUI_TOKEN_FRACTION = /\b(\d+(?:\.\d+)?)\s*([kKmM])\s*\/\s*(\d+(?:\.\d+)?)\s*([kKmM])\b/g;

const TUI_MIN_WINDOW_TOKENS = 32_000;

/**
 * Footer permission after the model name. Walks left from this `·` for
 * `Grok 4.6`. Hyphenated labels are what the unified TUI paints
 * (`always-approve`); camelCase is Kangentic's own PermissionMode names.
 */
const TUI_PERMISSION_DOT = /\u00b7\s*(?:always-approve|bypass-permissions|bypassPermissions|accept-edits|acceptEdits|dont-ask|dontAsk|never-ask|default|plan|auto)\b/gi;

const TUI_EFFORT_SUFFIX = /(?:\s+\((?:xhigh|high|medium|low)\)|\s+(?:xhigh|high|medium|low))$/i;

/** Tail of stripped TUI text kept across chunks so `17k / 256k` can straddle a flush. */
const TUI_TAIL = 96;

/** Cap on a TUI model name. Display names are short (`Grok 4.6 High`). */
const TUI_MODEL_MAX_CHARS = 48;

/** Cap on tokens collected walking left from `· always-approve` or `· 7.8%`. */
const TUI_MODEL_MAX_TOKENS = 5;

interface TuiOccupancy {
  percent: number;
  usedTokens?: number;
  contextWindowSize?: number;
  matchStart: number;
}

interface TuiStatus {
  occupancy: TuiOccupancy | null;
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
  /** Last TUI used-token count emitted with a fraction occupancy. */
  private lastTuiUsedTokens: number | null = null;
  /** Last TUI window size emitted with a fraction occupancy. */
  private lastTuiWindow: number | null = null;
  /** Last TUI model emitted, to skip identical redraws and to catch a mid-session switch. */
  private lastTuiModel: string | null = null;
  /** Trailing stripped TUI text, so occupancy can straddle a ConPTY flush. */
  private tuiTail = '';
  /** True once `tuiTail` was cut to its cap, so its first token may be a word's end. */
  private tuiTailCut = false;

  parseTelemetry(data: string): { usage?: SessionUsagePatch } | null {
    const tuiStatus = this.readTuiStatus(data);
    if (!tuiStatus) return null;
    const occupancy = tuiStatus.occupancy;
    const usage: SessionUsagePatch = {
      ...(occupancy
        ? {
            contextWindow: {
              usedPercentage: occupancy.percent,
              ...(occupancy.usedTokens !== undefined && occupancy.contextWindowSize !== undefined
                ? { usedTokens: occupancy.usedTokens, contextWindowSize: occupancy.contextWindowSize }
                : {}),
            },
          }
        : {}),
      ...(tuiStatus.model ? { model: reportedGrokTuiModel(tuiStatus.model) } : {}),
    };
    if (!usage.contextWindow && !usage.model) return null;
    return { usage };
  }

  /**
   * Occupancy and live model from the interactive status bar. Returns null
   * when this chunk has no new status (nothing matched, or the same numbers
   * and model as last time). Uses the LAST occupancy match so a tail that
   * still holds the previous `17k / 256k` cannot hide a later `18k / 256k`
   * on the same scan.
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

    const occupancy = readTuiOccupancy(scan, carried.length);
    const modelFromPermission = readTuiModelFromPermission(scan, carried.length, carriedWasCut);
    const modelFromPercent = occupancy && occupancy.usedTokens === undefined
      ? readTuiModelName(scan, occupancy.matchStart, carriedWasCut)
      : null;
    const model = modelFromPermission ?? modelFromPercent;

    if (!occupancy && !model) return null;
    const percent = occupancy?.percent ?? null;
    const usedTokens = occupancy?.usedTokens ?? null;
    const windowSize = occupancy?.contextWindowSize ?? null;
    if (
      percent === this.lastTuiPercent
      && usedTokens === this.lastTuiUsedTokens
      && windowSize === this.lastTuiWindow
      && model === this.lastTuiModel
    ) {
      return null;
    }
    this.lastTuiPercent = percent;
    this.lastTuiUsedTokens = usedTokens;
    this.lastTuiWindow = windowSize;
    this.lastTuiModel = model;
    return { occupancy, model };
  }
}

function reportedGrokTuiModel(displayName: string): SessionUsage['model'] {
  const id = grokModelIdFromDisplayName(displayName) ?? displayName;
  return { id, displayName, reportedByAgent: true };
}

function readTuiOccupancy(scan: string, carriedLength: number): TuiOccupancy | null {
  let latest: TuiOccupancy | null = null;
  for (const match of scan.matchAll(TUI_TOKEN_FRACTION)) {
    const matchStart = match.index ?? 0;
    if (matchStart + match[0].length <= carriedLength) continue;
    const usedTokens = compactTokenCount(Number.parseFloat(match[1]), match[2]);
    const contextWindowSize = compactTokenCount(Number.parseFloat(match[3]), match[4]);
    if (!(usedTokens >= 0) || !(contextWindowSize >= TUI_MIN_WINDOW_TOKENS) || usedTokens > contextWindowSize) continue;
    latest = {
      percent: (usedTokens / contextWindowSize) * 100,
      usedTokens,
      contextWindowSize,
      matchStart,
    };
  }
  if (latest) return latest;
  for (const match of scan.matchAll(TUI_PERCENT)) {
    const matchStart = match.index ?? 0;
    if (matchStart + match[0].length <= carriedLength) continue;
    const percent = Number.parseFloat(match[1]);
    if (!Number.isFinite(percent) || percent < 0) continue;
    latest = { percent: Math.min(100, percent), matchStart };
  }
  return latest;
}

function compactTokenCount(value: number, unit: string): number {
  if (!Number.isFinite(value) || value < 0) return Number.NaN;
  const scale = unit.toLowerCase() === 'm' ? 1_000_000 : 1_000;
  return Math.round(value * scale);
}

function readTuiModelFromPermission(scan: string, carriedLength: number, scanStartCut: boolean): string | null {
  let latestStart: number | null = null;
  for (const match of scan.matchAll(TUI_PERMISSION_DOT)) {
    const matchStart = match.index ?? 0;
    if (matchStart + match[0].length <= carriedLength) continue;
    latestStart = matchStart;
  }
  if (latestStart === null) return null;
  return readTuiModelName(scan, latestStart, scanStartCut);
}

/**
 * Display name immediately before `matchStart` on the same line. Walks left
 * at most five tokens so `done. Grok 4.6 · always-approve` keeps `Grok 4.6`
 * and a glued conversation line does not become the whole prefix. A trailing
 * effort word (`(high)`, `High`) is dropped: that is the effort row, not the
 * model id.
 */
function readTuiModelName(scan: string, matchStart: number, scanStartCut: boolean): string | null {
  const lineStart = Math.max(scan.lastIndexOf('\n', matchStart - 1), scan.lastIndexOf('\r', matchStart - 1)) + 1;
  const lastLine = scan.slice(lineStart, matchStart).trim().replace(TUI_EFFORT_SUFFIX, '');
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
  if (name.length === 0 || name.length > TUI_MODEL_MAX_CHARS) return null;
  return name;
}

function isTuiModelToken(token: string): boolean {
  if (/^\d+(?:\.\d+)?$/.test(token)) return true;
  if (token.endsWith('.')) return false;
  return /^[A-Za-z][A-Za-z0-9.+()-]*$/.test(token);
}
