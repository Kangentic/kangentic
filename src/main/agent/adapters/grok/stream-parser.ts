import { stripAnsiControlCodes } from '../../../../shared/terminal/ansi-strip';
import {
  type SessionUsage,
  type SessionUsagePatch,
  type StreamOutputParser,
} from '../../../../shared/types';
import { readTuiModelName } from '../../shared/tui-status-bar';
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
  /** Last non-`Grok` name looked up in the models cache, so a repaint of it costs no cache stat. */
  private lastCheckedName: string | null = null;
  /** Whether the models cache listed `lastCheckedName`. */
  private lastCheckedIsGrok = false;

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
   * and model as last time). Occupancy and model are compared apart: the
   * header and the footer can repaint in different chunks, and a chunk that
   * carries only one of them is not a change to the other. Uses the LAST
   * occupancy match so a tail that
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

    const readOccupancy = readTuiOccupancy(scan, carried.length);
    const modelFromPermission = this.grokModelNameOrNull(readTuiModelFromPermission(scan, carried.length, carriedWasCut));
    const isPercentOnly = readOccupancy !== null && readOccupancy.usedTokens === undefined;
    const modelFromPercent = isPercentOnly
      ? this.grokModelNameOrNull(readGrokTuiModelName(scan, readOccupancy.matchStart, carriedWasCut))
      : null;
    // This parser runs on every Grok session, and a 1.x session paints no bar:
    // a `Coverage · 85%` line in its answer must set nothing. A bare percent
    // counts only beside a Grok model's name; the fraction needs no name,
    // since its window floor already rules out conversation text.
    const occupancy = isPercentOnly && modelFromPercent === null ? null : readOccupancy;
    const model = modelFromPermission ?? modelFromPercent;

    const occupancyChanged = occupancy !== null && (
      occupancy.percent !== this.lastTuiPercent
      || (occupancy.usedTokens ?? null) !== this.lastTuiUsedTokens
      || (occupancy.contextWindowSize ?? null) !== this.lastTuiWindow
    );
    const modelChanged = model !== null && model !== this.lastTuiModel;
    if (!occupancyChanged && !modelChanged) return null;
    if (occupancyChanged) {
      this.lastTuiPercent = occupancy.percent;
      this.lastTuiUsedTokens = occupancy.usedTokens ?? null;
      this.lastTuiWindow = occupancy.contextWindowSize ?? null;
    }
    if (modelChanged) this.lastTuiModel = model;
    return { occupancy: occupancyChanged ? occupancy : null, model: modelChanged ? model : null };
  }

  /**
   * The name when it is a Grok model: one that starts with `Grok`, or one the
   * models cache lists. Anything else is the agent's own text. The cache
   * lookup stats `models_cache.json`, so the last answer for a non-`Grok`
   * name is kept and a repaint of the same line asks nothing.
   */
  private grokModelNameOrNull(name: string | null): string | null {
    if (name === null) return null;
    if (/^grok\b/i.test(name)) return name;
    if (name !== this.lastCheckedName) {
      this.lastCheckedName = name;
      this.lastCheckedIsGrok = grokModelIdFromDisplayName(name) !== null;
    }
    return this.lastCheckedIsGrok ? name : null;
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
  return readGrokTuiModelName(scan, latestStart, scanStartCut);
}

/**
 * Display name immediately before `matchStart` on the same line, through the
 * walk Cursor's bar uses too. A trailing effort word (`(high)`, `High`) is
 * dropped first: that is the effort row, not the model id.
 */
function readGrokTuiModelName(scan: string, matchStart: number, scanStartCut: boolean): string | null {
  return readTuiModelName(scan, matchStart, scanStartCut, TUI_EFFORT_SUFFIX);
}
