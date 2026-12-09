import {
  EventType,
  type SessionEvent,
  type SessionUsage,
  type SessionUsagePatch,
  type StreamOutputParser,
} from '../../../../shared/types';
import { TuiStatusBarReader } from '../../shared/tui-status-bar';
import { resolveCachedCursorModel } from './capability-discovery';

/**
 * Cursor's interactive TUI paints the live model and occupancy on the status
 * bar as `Composer 2.5 · 7.8%`, read by the shared `TuiStatusBarReader`.
 * Interactive Skip Approvals (`--trust --force`) prints no stream-json, so
 * this is the only live percent and the only live model the card can read.
 *
 * Parses Cursor CLI's `--output-format stream-json` NDJSON stream as it
 * arrives over the PTY. Each session gets its own instance via
 * `CursorAdapter.runtime.streamOutput.createParser()`.
 *
 * Event shapes are documented at:
 * https://cursor.com/docs/cli/reference/output-format
 *
 * Init event (non-interactive stream-json model + session id):
 *   {"type":"system","subtype":"init","session_id":"<uuid>",
 *    "model":"<display name>","permissionMode":"default",...}
 *
 * Tool events drive Thinking/Idle through the activity state machine:
 *   {"type":"tool_call","subtype":"started","call_id":"...","tool_call":{...}}
 *   {"type":"tool_call","subtype":"completed","call_id":"...","tool_call":{...}}
 *
 * Terminal result event (carries duration; optional cost surface), which is
 * also the print run's turn end, an Idle event:
 *   {"type":"result","subtype":"success","duration_ms":5234,...}
 *
 * Cursor uses a single `model` string (e.g. "Claude 4 Sonnet") with no
 * separate id/displayName split. The pill shows that display name. The stored
 * id is resolved against `--list-models` when a catalog is cached, so a
 * later spawn does not pass the display spelling to `--model`.
 */
export class CursorStreamParser implements StreamOutputParser {
  /**
   * Cap on the rolling partial-line buffer. Cursor's init event runs
   * well under 1KB; 8KB matches `SessionIdScanner.bufferMax` and is two
   * ConPTY flush boundaries. Without this cap, a producer that emits
   * data with no newlines (raw TUI output in interactive mode, a
   * malformed unbroken stream) would grow `carry` without bound.
   */
  private static readonly MAX_CARRY = 8192;

  /**
   * Trailing partial line carried into the next parse pass. Cursor's
   * init event is well under ConPTY's ~4KB flush boundary so it almost
   * always arrives intact, but a chunk boundary can land mid-line at
   * any point and a buffered carry-over keeps us safe.
   */
  private carry = '';
  /**
   * True once this stream's `system/init` line arrived, which a print run
   * emits "once at the beginning of each session" (output-format docs). Only
   * then is a `result` line the run's turn end: on a session screen the same
   * parser reads TUI text, where a JSON line in the agent's own answer must
   * not end a turn.
   */
  private sawInit = false;
  /** The status bar's occupancy and model, read across this session's chunks. */
  private readonly statusBar = new TuiStatusBarReader();

  parseTelemetry(data: string): {
    usage?: SessionUsagePatch;
    events?: SessionEvent[];
  } | null {
    const combined = this.carry + data;
    const lines = combined.split(/\r?\n/);
    // The last element is whatever followed the final newline (or the
    // entire chunk if no newline appeared) - hold it back as carry.
    const tail = lines.pop() ?? '';
    this.carry = tail.length > CursorStreamParser.MAX_CARRY
      ? tail.slice(tail.length - CursorStreamParser.MAX_CARRY)
      : tail;

    let usage: SessionUsagePatch | undefined;
    let events: SessionEvent[] | undefined;

    for (const rawLine of lines) {
      if (rawLine.length === 0) continue;
      // Real Cursor PTY output prefixes the very first JSON line with
      // terminal init sequences (`\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[H`
      // on Windows ConPTY) and can intersperse OSC title updates between
      // later lines too. JSON.parse would reject the whole line for those
      // leading bytes, so locate the first `{` and parse from there.
      // Anything before that brace is guaranteed to be non-JSON because
      // Cursor's stream-json events are one balanced object per line.
      const jsonStart = rawLine.indexOf('{');
      if (jsonStart < 0) continue;
      const line = rawLine.slice(jsonStart);
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry)) continue;
      const type = entry.type;
      const subtype = entry.subtype;

      if (type === 'system' && subtype === 'init') {
        this.sawInit = true;
        const model = entry.model;
        if (typeof model === 'string' && model.length > 0) {
          usage = { ...usage, model: reportedCursorModel(model) };
        }
      } else if (type === 'tool_call' && subtype === 'started') {
        const toolName = extractToolName(entry.tool_call);
        events = events ?? [];
        events.push({
          ts: Date.now(),
          type: EventType.ToolStart,
          tool: toolName,
          detail: toolName,
        });
      } else if (type === 'tool_call' && subtype === 'completed') {
        const toolName = extractToolName(entry.tool_call);
        events = events ?? [];
        events.push({
          ts: Date.now(),
          type: EventType.ToolEnd,
          tool: toolName,
          detail: toolName,
        });
      } else if (type === 'result' && subtype === 'success') {
        const durationMs = entry.duration_ms;
        if (typeof durationMs === 'number' && durationMs > 0) {
          usage = {
            ...usage,
            cost: { totalCostUsd: 0, totalDurationMs: durationMs },
          };
        }
        // The print run's turn end: "The stream ends with a terminal `result`
        // event on success" (output-format docs). A session screen prints no
        // NDJSON, so its turn end is the `stop` hook's alone, never both. A
        // failed run exits without one, and its exit ends the session.
        if (this.sawInit) {
          events = events ?? [];
          events.push({ ts: Date.now(), type: EventType.Idle });
        }
      }
    }

    const tuiStatus = this.statusBar.read(data);
    if (tuiStatus) {
      // The percent alone: the bar paints no window and no token counts, and
      // the merge keeps the rest of the session's window.
      usage = {
        ...usage,
        contextWindow: { usedPercentage: tuiStatus.percent },
        ...(tuiStatus.model ? { model: reportedCursorModel(tuiStatus.model) } : {}),
      };
    }

    if (!usage && !events) return null;
    return { usage, events };
  }
}

/** The usage model block for a name Cursor itself reported (init event or status bar). */
function reportedCursorModel(displayName: string): SessionUsage['model'] {
  return { id: resolveCachedCursorModel(displayName), displayName, reportedByAgent: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Cursor wraps each tool call in a single-key object whose key is the
 * tool name (`readToolCall`, `writeToolCall`, ...). Strip the trailing
 * `ToolCall` to get the bare tool name; fall back to `'tool'` when the
 * shape doesn't match. Activity tracking only reads ToolStart/ToolEnd
 * transitions, so an opaque label is fine when extraction fails.
 */
function extractToolName(toolCall: unknown): string {
  if (!isRecord(toolCall)) return 'tool';
  const keys = Object.keys(toolCall);
  if (keys.length === 0) return 'tool';
  const key = keys[0];
  return key.endsWith('ToolCall') ? key.slice(0, -'ToolCall'.length) : key;
}
