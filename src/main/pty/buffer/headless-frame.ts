import { Terminal, type ITerminalAddon } from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import { activateUnicode11 } from '../../../shared/terminal/xterm-unicode11';
import { timeSyncWork } from '../../diagnostics/event-loop-lag';
import { SERIALIZED_SCROLLBACK_LINES } from '../host/protocol';
import type { TerminalCursor } from './terminal-mode-reset';

/**
 * `@xterm/headless` declares its OWN `ITerminalAddon` (structurally identical
 * to `@xterm/xterm`'s: `activate(terminal)` + `dispose()`), while
 * `SerializeAddon` implements the `@xterm/xterm` one. The two are nominally
 * distinct modules, so `loadAddon` rejects the addon on type identity alone
 * even though it is byte-for-byte compatible at runtime (the serialize addon
 * reads only the core buffer/mode APIs that headless also exposes). This is the
 * single, minimal typed bridge - no `any`, no runtime shim - between them.
 */
type HeadlessTerminalAddon = ITerminalAddon;

/**
 * The DECSTBM margins of one buffer, 0-based and inclusive.
 *
 * xterm has no PUBLIC read path for the scroll region. `IModes` is a bag of
 * mode FLAGS, and DECSTBM is two integers of buffer state, so it structurally
 * cannot appear there; `IBuffer` exposes cursor and viewport geometry only. The
 * margins do live on the internal `Buffer` (`InputHandler.setScrollRegion`
 * writes them), unmangled in the shipped bundle, and `_core` is the same private
 * door `src/renderer/utils/terminal-grid-registry.ts` goes through. The public
 * alternative is a DECRQSS round trip (`\x1bP$qr\x1b\\`, answered on `onData`),
 * which would turn a synchronous property read into an async protocol exchange
 * over the PTY's own data channel. Narrowly typed rather than cast to `any` so
 * the reach stays confined to these two numbers.
 */
interface TerminalWithScrollRegion {
  _core?: { buffers?: { active?: { scrollTop?: number; scrollBottom?: number } } };
}

/**
 * One line of xterm's internal `Buffer`, as much of it as the alt-buffer trim in
 * `trimAltBufferLines` uses. The public `IBufferLine` is read-only and has no
 * `resize`. The cell is `unknown` because it only passes from `getNullCell` back
 * into xterm.
 */
interface InternalBufferLine {
  readonly length: number;
  resize(cols: number, fillCell: unknown): boolean;
}

/**
 * The alt buffer's line store, reached through the same private `_core` door
 * as `TerminalWithScrollRegion` and narrowly typed for the same reason.
 */
interface TerminalWithAltBuffer {
  _core?: {
    buffers?: {
      alt?: {
        lines?: { readonly length: number; get(index: number): InternalBufferLine | undefined };
        getNullCell?: () => unknown;
      };
    };
  };
}

/** What xterm's write buffer calls to parse one queued chunk. */
type WriteBufferAction = (data: string | Uint8Array, promiseResult?: boolean) => void | Promise<boolean>;

/**
 * The write buffer that runs the parse, reached through the same private
 * `_core` door. `write()` only queues a chunk; xterm parses it later, on a
 * timer of its own, by calling `_action` for each queued chunk inside
 * `WriteBuffer._innerWrite`. So a span around `write()` measures the enqueue
 * and never the parse, and a watchdog line for a loop held in the parse would
 * name no step. Wrapping `_action` is the one place the parse can be labeled
 * (Sentry DESKTOP-43). `_action` is an instance field set in the
 * WriteBuffer's constructor, so replacing it changes only this terminal.
 */
interface TerminalWithWriteBuffer {
  _core?: { _writeBuffer?: { _action?: WriteBufferAction } };
}

/** The span label of the headless parse, as a heartbeat stall's watchdog line names it. */
export const HEADLESS_PARSE_SPAN_LABEL = 'pty:headless-parse';
/** The span label of the serialize that answers a replay or a seed frame. */
export const HEADLESS_SERIALIZE_SPAN_LABEL = 'pty:headless-serialize';

/**
 * Run every parse of `terminal`'s queued output inside a `timeSyncWork` span.
 * Returns false and changes nothing when the seam is missing (an xterm upgrade
 * moved it): the parse then runs unlabeled, which costs only the label.
 * `headless-frame.test.ts` fails when that happens.
 */
export function labelHeadlessParse(terminal: Terminal): boolean {
  const writeBuffer = (terminal as unknown as TerminalWithWriteBuffer)._core?._writeBuffer;
  const parse = writeBuffer?._action;
  if (!writeBuffer || typeof parse !== 'function') return false;
  writeBuffer._action = (data, promiseResult) => timeSyncWork(HEADLESS_PARSE_SPAN_LABEL, () => parse(data, promiseResult));
  return true;
}

/**
 * A per-session HEADLESS xterm parser kept in the MAIN process, fed the same
 * PTY output as the raw scrollback ring. Its serialized frame is a snapshot of
 * the PARSED grid - every currently-visible cell whatever its draw age - which
 * the mobile seed and the desktop alt-screen replay use instead of a raw 512KB
 * byte replay. A raw replay drops the write-once static cells of a fullscreen
 * TUI (e.g. Claude Code's static status-line segment) once the bytes that drew
 * them age out of the byte window; the parsed grid always carries them.
 *
 * Never call `.open()`: `@xterm/headless` has no DOM and runs the VT parser
 * plus buffer only.
 */
export class HeadlessFrameBuffer {
  private readonly terminal: Terminal;
  private readonly serializer: SerializeAddon;

  constructor(cols: number, rows: number) {
    this.terminal = new Terminal({
      cols: Math.max(1, Math.floor(cols)),
      rows: Math.max(1, Math.floor(rows)),
      scrollback: SERIALIZED_SCROLLBACK_LINES,
      allowProposedApi: true,
    });
    this.serializer = new SerializeAddon();
    this.terminal.loadAddon(this.serializer as unknown as HeadlessTerminalAddon);
    // Unicode 11 widths, in lockstep with the renderer terminals that replay
    // this parser's serialized frames. Needs none of the HeadlessTerminalAddon
    // cast machinery above: the helper's structural parameter type bridges
    // both packages.
    activateUnicode11(this.terminal);
    // Links are the renderer's. This parser only serializes frames, and the serialize
    // addon writes no link, so handling OSC 8 here buys nothing and costs a lot. xterm
    // keeps a marker for each row a link is drawn on, and the alternate screen never
    // releases one: a scrolling fullscreen agent reached 72,000 markers and 125 MB in a
    // replay of 6,000 frames, in a parser that runs for every session, watched or not.
    // UNWIND(xterm.js#4531): the day the addon serializes links, a replay can carry them
    // only if this parser kept them, so this line goes with that upgrade.
    this.terminal.parser.registerOscHandler(8, () => true);
    labelHeadlessParse(this.terminal);
  }

  /** Feed a raw PTY chunk into the parser (the same bytes the scrollback ring receives). */
  write(data: string): void {
    this.terminal.write(data);
  }

  /**
   * Resize the parsed grid to match a PTY resize, so serialized frames reflow to
   * the new geometry and no alt-screen row carries cells past the new width.
   */
  resize(cols: number, rows: number): void {
    this.terminal.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)));
    this.trimAltBufferLines();
  }

  /**
   * Cut every alt-screen line back to the grid width after a column shrink.
   *
   * xterm trims lines on a shrink only inside `Buffer.resize`'s reflow branch,
   * gated on `_isReflowEnabled`, which needs `_hasScrollback` (and a ConPTY
   * build of 21376 or later when `windowsPty` names one). The alt buffer has no
   * scrollback, so a shrink while the alt screen is up leaves its lines at the
   * old width for the rest of the session. The agent's frames and EL touch only the first
   * `cols` cells, so the cells past them keep whatever the wider frame drew. The
   * serialize addon clamps its rows to `terminal.cols`, so it no longer emits those
   * off-grid cells, but `lineAt` would read them into the Agent Monitor peek, and
   * a regrow would bring them back onto the grid (xtermjs/xterm.js#6228, still
   * open). A wide glyph cut in half needs nothing here: `line.resize` blanks it.
   *
   * The normal buffer needs none of this. It reflows, because this parser sets
   * no `windowsPty`, and xterm trims it after the reflow. While the normal
   * buffer is active the loop finds nothing to trim, because
   * `activateNormalBuffer` clears the alt lines and `fillViewportRows` rebuilds
   * them at the current width on the next switch.
   *
   * `line.resize` is the call xterm's own reflow branch makes. If an xterm
   * upgrade renames these internals, the early return turns the trim into a
   * silent no-op; the 'alt-screen column shrink' tests in
   * `tests/unit/headless-frame.test.ts` are the tripwire for that.
   */
  private trimAltBufferLines(): void {
    const altBuffer = (this.terminal as unknown as TerminalWithAltBuffer)._core?.buffers?.alt;
    const lines = altBuffer?.lines;
    if (!altBuffer || !lines || typeof altBuffer.getNullCell !== 'function') return;
    // Read back rather than reuse the requested width, so xterm's own clamp applies.
    const cols = this.terminal.cols;
    const nullCell = altBuffer.getNullCell();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines.get(index);
      if (!line || line.length <= cols) continue;
      line.resize(cols, nullCell);
    }
  }

  /**
   * SYNCHRONOUS, per-row grid access for the Agent Monitor's output peek.
   *
   * Deliberately NOT `serialize()`. That builds a self-contained replay frame of
   * the whole grid plus `SERIALIZED_SCROLLBACK_LINES` of history and is `async`,
   * both of which are wrong here: the peek wants a handful of plain-text rows,
   * sampled on a timer, from a synchronous context.
   *
   * Exposed one row at a time rather than as a snapshot array so the caller reads
   * only what it uses. The peek walks up from the cursor and stops as soon as it
   * has enough lines, so materializing the viewport would spend an `xterm`
   * cell-walk and a string allocation on rows nobody looks at, for every session
   * that produced output, twice a second.
   *
   * Unlike `serialize()` these do NOT flush first, so they can read a grid that
   * is one macrotask behind the newest chunk (see `serialize`). That is deliberate:
   * the peek is sampled on a repeating timer and self-heals on the next tick, so
   * paying a flush barrier per sample would buy nothing. Do not "fix" it by
   * making these async.
   */

  /** Absolute buffer row the cursor sits on. */
  cursorRow(): number {
    const buffer = this.terminal.buffer.active;
    return buffer.baseY + buffer.cursorY;
  }

  /**
   * Lowest absolute row a peek should look at, bounding the walk on a grid that
   * is mostly blank.
   *
   * @param lookbackRows Already-scrolled rows to allow ABOVE the viewport, for
   *   the case where the cursor sits near the top of a freshly-scrolled viewport
   *   and the interesting output has just passed above it.
   */
  peekFloorRow(lookbackRows: number): number {
    const buffer = this.terminal.buffer.active;
    return Math.max(0, buffer.baseY - Math.max(0, Math.floor(lookbackRows)));
  }

  /** Plain text of one absolute buffer row; empty string when the row is gone. */
  lineAt(row: number): string {
    const line = this.terminal.buffer.active.getLine(row);
    return line ? line.translateToString(true) : '';
  }

  /** Plain text of the visible rows, top first: the screen a TUI is showing. */
  screenRows(): string[] {
    const top = this.terminal.buffer.active.baseY;
    const rows: string[] = [];
    for (let row = 0; row < this.terminal.rows; row += 1) rows.push(this.lineAt(top + row));
    return rows;
  }

  /**
   * Where the cursor rests once the Reset terminal action has run: the normal
   * buffer's cursor when the reset leaves the alt screen, else the active one.
   * Viewport-relative, which is the space CUP addresses. Unflushed like the peek
   * reads above, because waiting on the parser would put the clear behind a
   * scrollback read that follows it. So a reset during a burst misses what the
   * parser still has queued, and the cursor sits there until the next absolute
   * move or repaint.
   */
  resetCursor(leavingAltScreen: boolean): TerminalCursor {
    const buffer = leavingAltScreen ? this.terminal.buffer.normal : this.terminal.buffer.active;
    return { row: buffer.cursorY, col: buffer.cursorX };
  }

  /**
   * Snapshot the parsed grid as a self-contained escape-sequence frame a fresh
   * xterm can cold-replay (the mobile seed, and the desktop alt-screen replay
   * via PtyBufferManager.getReplaySnapshot).
   *
   * The snapshot is ATOMIC WITH THE FLUSH BARRIER. xterm parses `write()`
   * chunks asynchronously (the parse runs on a later macrotask), so a
   * zero-length write's callback is the point where every chunk fed BEFORE
   * this call has been parsed - and the grid is serialized synchronously
   * inside that callback, before the parse loop can consume chunks queued
   * BEHIND the barrier. That makes the frame's content boundary exact: bytes
   * fed before serialize() are in, bytes fed after are out, deterministically.
   * getReplaySnapshot's exactly-once accounting of bytes that race a sample
   * rests on this; do not move the serialize back out to a post-await line.
   *
   * The serialize addon includes the alt buffer (`excludeAltBuffer` left at
   * its false default) and the active terminal modes (`excludeModes` left
   * false): it emits the serialized normal buffer first, then the
   * `\x1b[?1049h` switch MID-STREAM followed by the alt grid, and re-asserts
   * DECCKM / mouse-tracking / bracketed-paste / focus modes from
   * `terminal.modes`. So the frame is self-contained - the receiver lands in
   * the right screen with the right input modes without any extra prefix -
   * but the switch is not a leading marker; never `startsWith` on it.
   *
   * Since 6.1 the addon also emits the DECSTBM scroll region, as its very last
   * sequence, with no cursor restore after it, and DECSTBM homes the cursor. So
   * `scrollRegionSuffix` follows it with the region again and the cursor
   * restore. That suffix is the frame's TAIL by construction; do not append
   * anything after it that assumes a home cursor.
   *
   * `scrollbackLines` is how many history rows above the grid the frame
   * carries (default SERIALIZED_SCROLLBACK_LINES, which is also what the
   * parser retains, so a larger value adds nothing). 0 serializes the grid
   * alone. The grid, the modes and the scroll region are whole at every
   * value, so a smaller frame is a shorter history and never a broken screen.
   */
  async serialize(scrollbackLines: number = SERIALIZED_SCROLLBACK_LINES): Promise<string> {
    const historyRows = Number.isFinite(scrollbackLines)
      ? Math.min(SERIALIZED_SCROLLBACK_LINES, Math.max(0, Math.floor(scrollbackLines)))
      : SERIALIZED_SCROLLBACK_LINES;
    return new Promise<string>((resolve, reject) => {
      this.terminal.write('', () => {
        // The callback runs inside xterm's parse loop, so a throw here (e.g. a
        // serializer disposed mid-sample) would otherwise escape as an uncaught
        // main-process exception instead of rejecting this promise.
        try {
          resolve(timeSyncWork(
            HEADLESS_SERIALIZE_SPAN_LABEL,
            () => this.serializer.serialize({ scrollback: historyRows }) + this.scrollRegionSuffix(),
          ));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  /**
   * Active DECSTBM margins, or null when the region already spans the whole
   * grid (the default, and the common case - a full-screen region needs no
   * re-assert, so the suffix costs zero bytes for every session that never sets
   * one).
   */
  private activeScrollRegion(): { top: number; bottom: number } | null {
    const activeBuffer = (this.terminal as unknown as TerminalWithScrollRegion)._core?.buffers?.active;
    const top = activeBuffer?.scrollTop;
    const bottom = activeBuffer?.scrollBottom;
    if (typeof top !== 'number' || typeof bottom !== 'number') return null;
    if (top <= 0 && bottom >= this.terminal.rows - 1) return null;
    return { top, bottom };
  }

  /**
   * Re-assert the scroll region, and put the cursor back where the frame left
   * it.
   *
   * Up to xterm 6.0 the serialize addon carried no margins at all, so a replayed
   * frame landed in a terminal whose region spanned the full viewport, and a TUI
   * that set a region went on believing in margins the terminal no longer had.
   * Since 6.1 (xtermjs/xterm.js#5547) the addon emits the region itself, last,
   * read through the same private `_core` door, and stops there. So the region
   * now arrives twice, which is harmless: DECSTBM is idempotent. Re-asserting it
   * keeps the frame whole even if the addon's read breaks, and the CUP after it
   * is still the only cursor repair.
   *
   * The region half is currently DORMANT for Claude Code, and deliberately kept
   * anyway. Its binary ships a DECSTBM capability gate alongside SD/IL emission,
   * and the gate stays shut while the terminal sends no XTVERSION reply:
   * measured with `claude --debug` up to 2.1.250, it logs
   * `XTVERSION: no reply (terminal ignored query)` and then `DECSTBM: gated`,
   * with or without TERM=xterm-256color, so the gate keys on the handshake.
   * xterm 6.1 answers XTVERSION by default (xtermjs/xterm.js#5502); the renderer
   * swallows the query (`swallowXtversionQuery`,
   * `src/renderer/utils/terminal-query-replies.ts`), which keeps the gate shut.
   * It can still reopen on a Claude upgrade, silently, and the resulting bug is
   * expensive to re-diagnose - hence the guard. The origin-mode branch below is
   * NOT dormant.
   *
   * Order is load-bearing, twice over:
   *
   * - The region must FOLLOW the frame. Set before it, the frame's own row
   *   writes would scroll against it and reflow the replay.
   * - The region must be followed by an absolute CUP. DECSTBM homes the cursor
   *   (`InputHandler.setScrollRegion` ends in `_setCursor(0, 0)`), which would
   *   otherwise discard the position the addon's relative moves just built. The
   *   addon's own trailing DECSTBM has exactly that effect.
   *
   * The CUP is also emitted for a full-screen region when origin mode is on,
   * because the addon appends its own `\x1b[?6h` AFTER its cursor restore and
   * DECSET 6 homes the cursor too - so that frame arrives with the cursor at
   * home whatever the margins are. Same clobber, same one-line repair.
   */
  private scrollRegionSuffix(): string {
    const region = this.activeScrollRegion();
    const originMode = this.terminal.modes.originMode;
    if (!region && !originMode) return '';

    const buffer = this.terminal.buffer.active;
    // CUP's row is region-relative under origin mode and absolute otherwise; its
    // column is unaffected either way (`_setCursor` offsets only y). `cursorY`
    // is already viewport-relative, which is the space CUP addresses.
    const cursorRow = originMode ? buffer.cursorY - (region?.top ?? 0) + 1 : buffer.cursorY + 1;
    const regionSequence = region ? `\x1b[${region.top + 1};${region.bottom + 1}r` : '';
    return `${regionSequence}\x1b[${Math.max(1, cursorRow)};${buffer.cursorX + 1}H`;
  }

  dispose(): void {
    this.serializer.dispose();
    this.terminal.dispose();
  }
}
