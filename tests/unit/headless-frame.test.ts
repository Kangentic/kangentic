import { describe, it, expect, afterEach } from 'vitest';
import { Terminal } from '@xterm/headless';
import {
  HEADLESS_PARSE_SPAN_LABEL,
  HEADLESS_SERIALIZE_SPAN_LABEL,
  HeadlessFrameBuffer,
  labelHeadlessParse,
} from '../../src/main/pty/buffer/headless-frame';
import { setSyncSpanLabelSink } from '../../src/main/diagnostics/event-loop-lag';
import { activateUnicode11 } from '../../src/shared/terminal/xterm-unicode11';

/**
 * Cold-replay a serialized frame into a fresh parser, exactly as the renderer
 * does (xterm.reset() then write) - including the renderer's Unicode 11 width
 * table, so round-trip assertions exercise the real serialize/replay pair.
 * Awaits xterm's own write callback so the parse has actually landed before
 * the assertions read the buffer.
 */
async function replayIntoFreshTerminal(payload: string, cols = 80, rows = 24): Promise<Terminal> {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true });
  activateUnicode11(terminal);
  await new Promise<void>((resolve) => {
    terminal.write(payload, () => resolve());
  });
  return terminal;
}

/**
 * The scroll region has no public read path (see the note on
 * TerminalWithScrollRegion in headless-frame.ts), so the assertions go through
 * the same private door the production code does, cast through `unknown`.
 */
function readScrollRegion(terminal: Terminal): { top: number; bottom: number } {
  interface CoreAccessor {
    _core: { buffers: { active: { scrollTop: number; scrollBottom: number } } };
  }
  const activeBuffer = (terminal as unknown as CoreAccessor)._core.buffers.active;
  return { top: activeBuffer.scrollTop, bottom: activeBuffer.scrollBottom };
}

/**
 * HeadlessFrameBuffer.serialize underlies both the mobile seed
 * (PtyBufferManager.getSerializedFrame) and the desktop alt-screen replay
 * (PtyBufferManager.getReplaySnapshot). Both call sites, and the atomic
 * flush-barrier boundary that makes serialize()'s content cutoff exact, are
 * already exercised through PtyBufferManager in pty-buffer-manager.test.ts.
 *
 * This file targets behavior that lives entirely inside HeadlessFrameBuffer
 * and is not observable through those higher-level callers: serialize()
 * REJECTS (rather than throwing into xterm's own write/parse loop as an
 * uncaught main-process exception) when the serializer itself throws
 * mid-callback; the DECSTBM/origin-mode suffix round trip; the Unicode 11
 * width table that keeps the parsed grid aligned with what the producing TUI
 * drew (see the 'Unicode 11 width parity' block); and the alt-buffer line trim
 * after a column shrink (see the 'alt-screen column shrink' block).
 *
 * Real timers throughout: serialize() awaits xterm's own macrotask flush
 * barrier (a zero-length terminal.write callback), matching the real-timer
 * discipline of the getSerializedFrame / getReplaySnapshot blocks in
 * pty-buffer-manager.test.ts.
 */
describe('HeadlessFrameBuffer', () => {
  // The pty host's event-loop watchdog names the step that held the loop from the span
  // running (Sentry DESKTOP-43). xterm parses a write later, on its own timer, so a span
  // around write() never covers the parse; only the wrapped write-buffer action does.
  describe('span labels for the event-loop watchdog', () => {
    afterEach(() => {
      setSyncSpanLabelSink(null);
    });

    it('runs the deferred parse and the serialize inside labelled spans', async () => {
      const labels: Array<string | null> = [];
      setSyncSpanLabelSink((label) => labels.push(label));
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('hello from the agent\r\n');
      expect(labels, 'write() only queues the chunk; the parse comes later').not.toContain(HEADLESS_PARSE_SPAN_LABEL);

      expect(await buffer.serialize()).toContain('hello from the agent');
      expect(labels).toContain(HEADLESS_PARSE_SPAN_LABEL);
      expect(labels).toContain(HEADLESS_SERIALIZE_SPAN_LABEL);
      // Each span hands the label back when it ends.
      expect(labels[labels.length - 1]).toBeNull();
    });

    it('finds the write buffer seam in the installed xterm, so an upgrade that moves it fails here', () => {
      const terminal = new Terminal({ cols: 10, rows: 2, allowProposedApi: true });
      activateUnicode11(terminal);
      expect(labelHeadlessParse(terminal)).toBe(true);
      terminal.dispose();
    });

    it('leaves a terminal without the seam alone, so the parse runs unlabelled rather than failing', () => {
      const withoutSeam = { _core: {} } as unknown as Terminal;
      expect(labelHeadlessParse(withoutSeam)).toBe(false);
    });
  });

  describe('OSC 8 links', () => {
    interface ParserAccessor {
      terminal: { _core: { buffer: { markers: unknown[] } } };
    }

    /** A fullscreen agent's link, drawn on every row in turn as its conversation scrolls. */
    const scrollingLink = (buffer: HeadlessFrameBuffer): void => {
      buffer.write('\x1b[?1049h');
      for (let row = 1; row <= 20; row += 1) {
        buffer.write(`\x1b[${row};1H\x1b]8;id=u-1;https://example.com/a\x1b\\https://example.com/a\x1b]8;;\x1b\\\x1b[K`);
      }
    };

    it('keeps no marker per row, which the alternate screen would never release', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      scrollingLink(buffer);
      await buffer.serialize();
      expect((buffer as unknown as ParserAccessor).terminal._core.buffer.markers).toHaveLength(0);
    });

    it('still serializes the text a link labels', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      scrollingLink(buffer);
      expect(await buffer.serialize()).toContain('https://example.com/a');
    });
  });

  describe('screenRows', () => {
    it('returns the visible rows, the last lines written, once the normal buffer has scrolled', async () => {
      const buffer = new HeadlessFrameBuffer(40, 4);
      buffer.write(Array.from({ length: 10 }, (_unused, index) => `line ${index + 1}`).join('\r\n'));
      // Parsing is asynchronous; serialize() waits for xterm's flush barrier.
      await buffer.serialize();

      expect(buffer.screenRows()).toEqual(['line 7', 'line 8', 'line 9', 'line 10']);
      buffer.dispose();
    });
  });

  describe('serialize', () => {
    it('rejects, rather than throwing uncaught, when the serializer throws mid-callback', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('some content');

      // The callback that invokes serializer.serialize() runs inside xterm's
      // own write/parse loop (see the comment on HeadlessFrameBuffer.serialize),
      // not in this test's stack frame - so reaching into the private
      // serializer to force a throw from exactly there is the only way to
      // exercise the boundary the try/catch guards. A cast through `unknown`
      // (never `any`) is the narrowest way to reach it from a test.
      interface SerializerAccessor {
        serializer: { serialize: (...args: unknown[]) => string };
      }
      (buffer as unknown as SerializerAccessor).serializer.serialize = () => {
        throw new Error('serializer disposed mid-sample');
      };

      await expect(buffer.serialize()).rejects.toThrow('serializer disposed mid-sample');

      buffer.dispose();
    });

    // serialize()'s barrier is an empty write, and a resize flushes the write queue synchronously.
    // @xterm/headless 6.1.0-beta.304 read an empty chunk as the end of the queue and dropped the rest:
    // the barrier's callback, so this promise never settled, and every byte behind it. Everything
    // that trusts a frame's cutoff rests on this: getReplaySnapshot's exactly-once accounting, and
    // getSeedFrame's barrierOffset, which has no deadline of its own but main's 15 s host timeout.
    it('keeps its barrier, and the bytes behind it, through a resize during output', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      const timedOut = Symbol('timed out');
      buffer.write('before the barrier\r\n');
      const frame = buffer.serialize();
      buffer.write('after the barrier\r\n');
      buffer.resize(100, 24);

      const settled = await Promise.race([
        frame,
        new Promise<symbol>((resolve) => { setTimeout(() => resolve(timedOut), 1000); }),
      ]);

      expect(settled).not.toBe(timedOut);
      expect(settled).toContain('before the barrier');
      expect(settled).not.toContain('after the barrier');
      const later = await buffer.serialize();
      expect(later.match(/before the barrier/g)).toHaveLength(1);
      expect(later.match(/after the barrier/g)).toHaveLength(1);

      buffer.dispose();
    });

    describe('history depth', () => {
      // 100 numbered rows on a 24-row grid: rows 1 to 76 scroll into history,
      // rows 77 to 100 are the grid.
      const rowLabel = (rowNumber: number): string => `row-${String(rowNumber).padStart(3, '0')}`;
      const rows = Array.from({ length: 100 }, (_, index) => rowLabel(index + 1));

      async function serializeWith(scrollbackLines?: number): Promise<string> {
        const buffer = new HeadlessFrameBuffer(80, 24);
        buffer.write(rows.join('\r\n'));
        const frame = await buffer.serialize(scrollbackLines);
        buffer.dispose();
        return frame;
      }

      it('carries the whole retained history by default', async () => {
        const frame = await serializeWith();
        expect(frame).toContain(rowLabel(1));
        expect(frame).toContain(rowLabel(100));
      });

      it('0 history rows serializes the grid alone, whole', async () => {
        const frame = await serializeWith(0);
        expect(frame).not.toContain(rowLabel(76));
        for (let rowNumber = 77; rowNumber <= 100; rowNumber++) expect(frame).toContain(rowLabel(rowNumber));
      });

      it('N history rows carries exactly the N rows above the grid', async () => {
        const frame = await serializeWith(10);
        expect(frame).not.toContain(rowLabel(66));
        expect(frame).toContain(rowLabel(67));
        expect(frame).toContain(rowLabel(100));
      });

      it('a negative depth is the grid alone, and a non-finite or oversized one is the retained history', async () => {
        const gridAlone = await serializeWith(0);
        expect(await serializeWith(-5)).toBe(gridAlone);
        const retained = await serializeWith();
        expect(await serializeWith(Number.NaN)).toBe(retained);
        expect(await serializeWith(Number.POSITIVE_INFINITY)).toBe(retained);
        expect(await serializeWith(1_000_000)).toBe(retained);
      });
    });

    it('a never-alt session serializes as a pure normal-buffer frame with its scrollback', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      // 40 numbered lines on a 24-row grid: the first ones scroll off into
      // the parser's retained scrollback.
      let lines = 'normal-buffer session\r\n';
      for (let lineNumber = 1; lineNumber <= 40; lineNumber += 1) {
        lines += `line ${lineNumber}\r\n`;
      }
      buffer.write(lines);

      const frame = await buffer.serialize();
      // The serialize addon emits the \x1b[?1049h switch only when the active
      // buffer is alternate; a never-alt frame must carry none, or the desktop
      // geometry-gated replay (getReplaySnapshot) would strand the session's
      // history in the wrong buffer.
      expect(frame).not.toContain('\x1b[?1049h');
      // And the frame round-trips through a cold replay: exact-row matches so
      // 'line 1' cannot pass as a substring of 'line 10'.
      const terminal = await replayIntoFreshTerminal(frame);
      const activeBuffer = terminal.buffer.active;
      const rowTexts: string[] = [];
      for (let row = 0; row < activeBuffer.length; row += 1) {
        rowTexts.push(activeBuffer.getLine(row)?.translateToString(true) ?? '');
      }
      // Normal-buffer SCROLLBACK is serialized too (bounded by the retention
      // window): these two scrolled off the 24-row viewport long before the
      // serialize and only the retained scrollback can carry them.
      expect(rowTexts).toContain('normal-buffer session');
      expect(rowTexts).toContain('line 1');
      // The live viewport rides along as well.
      expect(rowTexts).toContain('line 40');

      buffer.dispose();
    });
  });

  /**
   * The DECSTBM scroll region is TUI state that `terminal.modes` cannot hold:
   * it is a bag of mode FLAGS with no margin members. Up to xterm 6.0 the
   * serialize addon therefore dropped it, and every replay landed in a terminal
   * whose region spanned the full viewport while the agent still believed its
   * own margins were set, leaving each later region-relative op (SD, IL) acting
   * on the wrong rows. Since 6.1 the addon emits the region last, with no
   * cursor restore after it, so the frame's own suffix still owns the cursor.
   *
   * Claude Code's own DECSTBM use is currently gated OFF under xterm.js
   * (measured with `claude --debug`; see `scrollRegionSuffix`), so the region
   * branch guards against that gate reopening rather than repairing a live
   * break. The origin-mode branch is live regardless, which is why it has its
   * own case below.
   *
   * These assertions replay the frame the way the renderer does and read the
   * margins back out, which is the only way to observe the round trip.
   */
  describe('serialize scroll-region round trip', () => {
    it('restores the scroll region a replayed frame would otherwise drop', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('\x1b[?1049h');   // alt screen, as a fullscreen TUI uses
      buffer.write('\x1b[5;20r');    // DECSTBM rows 5..20 => 0-based 4..19
      buffer.write('\x1b[8;3Hhello');

      const replayed = await replayIntoFreshTerminal(await buffer.serialize());

      expect(readScrollRegion(replayed)).toEqual({ top: 4, bottom: 19 });

      buffer.dispose();
      replayed.dispose();
    });

    it('leaves the cursor where the frame left it, despite DECSTBM homing it', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('\x1b[?1049h');
      buffer.write('\x1b[5;20r');
      buffer.write('\x1b[8;3Hhello');

      const replayed = await replayIntoFreshTerminal(await buffer.serialize());

      // `\x1b[8;3H` then 5 printed cells: row 7, column 7 (both 0-based).
      // Without the CUP that follows the region, DECSTBM's own _setCursor(0, 0)
      // would leave this at the region top instead.
      expect(replayed.buffer.active.cursorY).toBe(7);
      expect(replayed.buffer.active.cursorX).toBe(7);

      buffer.dispose();
      replayed.dispose();
    });

    it('compensates for origin mode, whose CUP is region-relative', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('\x1b[?1049h');
      buffer.write('\x1b[5;20r');
      buffer.write('\x1b[?6h');      // DECOM: CUP rows become region-relative
      buffer.write('\x1b[3;1Hhi');   // row 3 OF THE REGION => absolute row 6

      // serialize() carries the flush barrier; cursorRow() deliberately does
      // not, so the source grid is only readable after the await.
      const frame = await buffer.serialize();
      expect(buffer.cursorRow()).toBe(6);

      const replayed = await replayIntoFreshTerminal(frame);

      expect(readScrollRegion(replayed)).toEqual({ top: 4, bottom: 19 });
      expect(replayed.buffer.active.cursorY).toBe(6);

      buffer.dispose();
      replayed.dispose();
    });

    it('adds nothing when the region already spans the grid', async () => {
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('\x1b[?1049h');
      buffer.write('plain output with no scroll region');

      // The suffix is region + CUP, so a session that never sets a region pays
      // zero bytes for this - which is every plain shell and most of a TUI's life.
      expect(await buffer.serialize()).not.toMatch(/\x1b\[\d+;\d+r/);

      buffer.dispose();
    });

    it('still emits a bare CUP for origin mode with no scroll region set', async () => {
      // scrollRegionSuffix's early return is `if (!region && !originMode) return '';`,
      // so origin mode alone (no region) must still fall through and emit a CUP.
      // The reason: the serialize addon appends its own `\x1b[?6h` AFTER its own
      // cursor restore, and DECSET 6 homes the cursor on its own, so without this
      // half of the condition a frame with origin mode on but no region would
      // always replay with the cursor stuck at home. Dropping the `originMode`
      // operand from the early-return condition (`!region && !originMode` ->
      // `!region`) makes this go red.
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('\x1b[?1049h');   // alt screen, as a fullscreen TUI uses
      buffer.write('\x1b[?6h');      // DECOM on, no DECSTBM region set
      buffer.write('\x1b[8;3Hhello'); // no active region, so this addresses absolutely

      const frame = await buffer.serialize();

      // No region was ever set, so the suffix must carry no DECSTBM re-assert.
      expect(frame).not.toMatch(/\x1b\[\d+;\d+r/);

      const replayed = await replayIntoFreshTerminal(frame);

      // Same landing spot as the plain cursor-survives-homing case: row 7, column 7
      // (both 0-based), from `\x1b[8;3H` plus five printed cells.
      expect(replayed.buffer.active.cursorY).toBe(7);
      expect(replayed.buffer.active.cursorX).toBe(7);

      buffer.dispose();
      replayed.dispose();
    });

    it('round-trips a region whose bottom touches the grid edge but whose top does not', async () => {
      // activeScrollRegion() treats a region as "spans the whole grid" (and drops
      // it) only when BOTH `top <= 0` and `bottom >= rows - 1` hold. Every other
      // test in this file uses top=4/bottom=19 on a 24-row grid, where both
      // operands are false, so `&&` and a mutated `||` agree and no existing test
      // can tell them apart. This region has top=4 (not <= 0) but bottom=23, the
      // last row of a 24-row grid (>= rows - 1): a real, non-full region that a
      // broken `||` would wrongly null out and silently drop.
      const buffer = new HeadlessFrameBuffer(80, 24);
      buffer.write('\x1b[?1049h');
      buffer.write('\x1b[5;24r');    // DECSTBM rows 5..24 => 0-based 4..23 (grid edge)
      buffer.write('\x1b[8;3Hhello');

      const frame = await buffer.serialize();

      expect(frame).toMatch(/\x1b\[\d+;\d+r/);

      const replayed = await replayIntoFreshTerminal(frame);

      expect(readScrollRegion(replayed)).toEqual({ top: 4, bottom: 23 });

      buffer.dispose();
      replayed.dispose();
    });

    it('restores the region from the frame suffix alone when the addon emits none', async () => {
      // Pins the suffix's own DECSTBM re-assert (`regionSequence` in
      // scrollRegionSuffix). Since the serialize addon 0.15 beta (xterm 6.1) the
      // addon emits the region as its last sequence, so every other case in this
      // block stays green with the suffix's copy deleted: the addon's region
      // reaches the replay anyway, and its trailing region plus the suffix's bare
      // CUP has the same tail as the suffix's region plus CUP. Stripping the
      // addon's region reproduces the 6.0 addon, so only the suffix can restore it.
      const buffer = new HeadlessFrameBuffer(80, 24);
      interface SerializerAccessor {
        serializer: { serialize: (...args: unknown[]) => string };
      }
      const serializer = (buffer as unknown as SerializerAccessor).serializer;
      const realSerialize = serializer.serialize.bind(serializer);
      let addonOutput = '';
      serializer.serialize = (...args: unknown[]) => {
        addonOutput = realSerialize(...args).replace(/\x1b\[\d+;\d+r$/, '');
        return addonOutput;
      };

      buffer.write('\x1b[?1049h');   // alt screen, as a fullscreen TUI uses
      buffer.write('\x1b[5;20r');    // DECSTBM rows 5..20 => 0-based 4..19
      buffer.write('\x1b[8;3Hhello');

      const frame = await buffer.serialize();

      // Guards against a vacuous pass: the stub ran, the grid reached it, and the
      // addon's output carries no DECSTBM anywhere, so the only region left in
      // the frame is the suffix's.
      expect(addonOutput).toContain('hello');
      expect(addonOutput).not.toMatch(/\x1b\[\d+;\d+r/);

      const replayed = await replayIntoFreshTerminal(frame);

      expect(readScrollRegion(replayed)).toEqual({ top: 4, bottom: 19 });
      // `\x1b[8;3H` then 5 printed cells: row 7, column 7 (both 0-based).
      expect(replayed.buffer.active.cursorY).toBe(7);
      expect(replayed.buffer.active.cursorX).toBe(7);

      buffer.dispose();
      replayed.dispose();
    });
  });

  /**
   * Agent TUIs (Claude Code) pad each row with spaces to the FULL terminal
   * width, counting modern emoji as double width, and rely on autowrap - not
   * CR/LF - to reach the next row. xterm's default Unicode V6 table scores
   * those emoji single width, so every emoji left the row one column short,
   * the wrap fired one character late, and each following row drifted one
   * column further left (task #557). The parser must run the Unicode 11
   * table (activateUnicode11) to wrap where the producer expected.
   */
  describe('Unicode 11 width parity', () => {
    // The task's live repro shape at 40 columns: row 0 is exactly full when
    // the check mark counts as TWO columns (1 + 2 + 37), so 'B' and 'C' reach
    // their rows purely by autowrap.
    const EMOJI_AUTOWRAP_FRAME =
      'A✅' + ' '.repeat(37) + 'B' + ' '.repeat(39) + 'C';

    // The frame's padding is WRITTEN spaces, which translateToString(true)
    // keeps (it trims only never-written null cells), so the row readers trim
    // trailing whitespace themselves - same as the devtools forensics dump.
    // What the assertions pin is where the wrap fired: under V6 the 'B'
    // survives any trim because it sits at the END of row 0.
    it('scores emoji double width, so autowrapped rows land where the TUI drew them', async () => {
      const buffer = new HeadlessFrameBuffer(40, 24);
      buffer.write(EMOJI_AUTOWRAP_FRAME);

      // serialize() carries the flush barrier; lineAt() deliberately does not,
      // so the grid is only readable after the await.
      await buffer.serialize();
      const sourceRow = (row: number): string => buffer.lineAt(row).replace(/\s+$/u, '');

      expect(sourceRow(0)).toBe('A✅');
      expect(sourceRow(1)).toBe('B');
      expect(sourceRow(2)).toBe('C');

      buffer.dispose();
    });

    it('round-trips an emoji frame through serialize into a fresh terminal without drift', async () => {
      const buffer = new HeadlessFrameBuffer(40, 24);
      buffer.write(EMOJI_AUTOWRAP_FRAME);

      const replayed = await replayIntoFreshTerminal(await buffer.serialize(), 40, 24);
      const replayedRow = (row: number): string =>
        (replayed.buffer.active.getLine(row)?.translateToString(true) ?? '').replace(/\s+$/u, '');
      const sourceRow = (row: number): string => buffer.lineAt(row).replace(/\s+$/u, '');

      // The ABSOLUTE expectations are load-bearing: a rows-match-the-source
      // assertion alone would pass with BOTH parsers on V6 (drifting in
      // lockstep), and if either side alone ever lost the addon would fail
      // only via the mismatch. Pinning 'B' to row 1 keeps this red in both
      // failure shapes.
      expect(replayedRow(0)).toBe('A✅');
      expect(replayedRow(1)).toBe('B');
      expect(replayedRow(2)).toBe('C');
      expect([replayedRow(0), replayedRow(1), replayedRow(2)])
        .toEqual([sourceRow(0), sourceRow(1), sourceRow(2)]);

      buffer.dispose();
      replayed.dispose();
    });
  });

  /**
   * xterm trims lines on a column shrink only inside its reflow branch, and the
   * alt buffer never reflows (it has no scrollback), so a shrink while the alt
   * screen is up left every alt line at the old width. The serialize addon walks
   * `line.length`, not `terminal.cols`, so it emitted the stale off-grid cells,
   * and where a row ended in null cells above a wrapped row it also emitted its
   * `-` wrap separator. Every reopen replayed text rows interleaved with dashed
   * rows. HeadlessFrameBuffer.resize trims the alt lines back to the grid.
   *
   * The assertions compare whole rows, not "no hyphen rows". With space-padded
   * wide rows the broken frame shifts rows without a single hyphen.
   */
  describe('alt-screen column shrink', () => {
    const trimmedRow = (text: string): string => text.replace(/\s+$/u, '');

    /** Rows 0..3 of a terminal's active buffer, trailing whitespace trimmed. */
    function replayedRows(terminal: Terminal): string[] {
      const activeBuffer = terminal.buffer.active;
      return [0, 1, 2, 3].map((row) =>
        trimmedRow(activeBuffer.getLine(activeBuffer.viewportY + row)?.translateToString(true) ?? ''));
    }

    /** Rows 0..3 of the source grid, read as the Agent Monitor peek reads them, with no cut.
     *  The trim in `HeadlessFrameBuffer.resize` is what keeps off-grid cells out of `lineAt`,
     *  so slicing here would hide a missing trim. `lineAt` has no flush barrier, so call this
     *  only after an awaited `serialize()`. The alt buffer has no scrollback, so absolute
     *  row N is viewport row N. */
    function sourceRows(buffer: HeadlessFrameBuffer): string[] {
      return [0, 1, 2, 3].map((row) => trimmedRow(buffer.lineAt(row)));
    }

    /**
     * Draw `wideRows` into the alt screen at 20x4, shrink to 10x4, and write
     * `narrowFrame`. The serialize between the wide write and the resize is the
     * flush barrier. Without it the resize lands before the parse, the alt screen
     * is entered at 10 columns, and the test passes against the broken code.
     */
    async function shrinkInsideAltScreen(wideRows: string[], narrowFrame: string): Promise<HeadlessFrameBuffer> {
      const buffer = new HeadlessFrameBuffer(20, 4);
      buffer.write('\x1b[?1049h' + wideRows.map((text, row) => `\x1b[${row + 1};1H${text}`).join(''));
      await buffer.serialize();
      buffer.resize(10, 4);
      buffer.write(narrowFrame);
      return buffer;
    }

    it('replays each row as the source grid holds it, with no cells past the new width', async () => {
      // Each wide row stops short of column 20, so its old last cells stay null.
      // The narrow frame pads rows to the full 10 columns and reaches rows 1 and
      // 3 by autowrap, as Claude Code draws.
      const buffer = await shrinkInsideAltScreen(
        ['wide row zero', 'wide row one', 'wide row two', 'wide row three'],
        '\x1b[H' + 'row0 text ' + 'row1\x1b[K\r\n' + 'row2 more ' + 'row3\x1b[K',
      );

      const replayed = await replayIntoFreshTerminal(await buffer.serialize(), 10, 4);

      expect(replayedRows(replayed)).toEqual(['row0 text', 'row1', 'row2 more', 'row3']);
      expect(sourceRows(buffer)).toEqual(['row0 text', 'row1', 'row2 more', 'row3']);

      buffer.dispose();
      replayed.dispose();
    });

    it('drops a wide glyph whose right half the shrink cut off', async () => {
      // `中` covers columns 9 and 10, so a 10-column trim keeps only its left
      // half. Left in place, the replay prints it at the last column, xterm
      // autowraps it onto the next row, and every row below shifts down.
      const buffer = await shrinkInsideAltScreen(
        ['row0 text中tail', 'second', 'third', 'fourth'],
        '',
      );

      const replayed = await replayIntoFreshTerminal(await buffer.serialize(), 10, 4);

      expect(replayedRows(replayed)).toEqual(['row0 text', 'second', 'third', 'fourth']);
      expect(sourceRows(buffer)).toEqual(['row0 text', 'second', 'third', 'fourth']);

      buffer.dispose();
      replayed.dispose();
    });

    it('keeps a wide glyph that ends exactly on the new last column', async () => {
      // `中` covers columns 8 and 9 of a 10-column grid, so both halves fit. Only a
      // glyph whose right half is cut off may be blanked. The text past it is cut.
      const buffer = await shrinkInsideAltScreen(
        ['row0 tex中tail', 'second', 'third', 'fourth'],
        '',
      );

      const replayed = await replayIntoFreshTerminal(await buffer.serialize(), 10, 4);

      expect(replayedRows(replayed)).toEqual(['row0 tex中', 'second', 'third', 'fourth']);
      expect(sourceRows(buffer)).toEqual(['row0 tex中', 'second', 'third', 'fourth']);

      buffer.dispose();
      replayed.dispose();
    });

    it('does not bring the cut cells back when the grid grows to its old width again', async () => {
      // Without the trim the alt lines keep their old width, so growing back to 20
      // columns would uncover the stale cells that were off-grid at 10.
      const buffer = await shrinkInsideAltScreen(
        ['wide row zero', 'wide row one', 'wide row two', 'wide row three'],
        '',
      );
      buffer.resize(20, 4);

      const replayed = await replayIntoFreshTerminal(await buffer.serialize(), 20, 4);

      expect(sourceRows(buffer)).toEqual(['wide row z', 'wide row o', 'wide row t', 'wide row t']);
      expect(replayedRows(replayed)).toEqual(['wide row z', 'wide row o', 'wide row t', 'wide row t']);

      buffer.dispose();
      replayed.dispose();
    });

    it('leaves the normal buffer to its own reflow, and an alt screen entered afterwards starts at the new width', async () => {
      // The trim reads only the alt lines, which are empty while the normal buffer
      // is active. A shrink here must reflow the normal rows as xterm does, and
      // the alt screen entered next must be built at 10 columns.
      const buffer = new HeadlessFrameBuffer(20, 4);
      // The second row keeps the cursor off the long row, which xterm does not reflow.
      buffer.write('normal text here\r\nnext');
      await buffer.serialize();
      buffer.resize(10, 4);
      buffer.write('\x1b[?1049h\x1b[1;1Halt row 0\x1b[2;1Halt row 1');
      const altReplayed = await replayIntoFreshTerminal(await buffer.serialize(), 10, 4);
      expect(replayedRows(altReplayed)).toEqual(['alt row 0', 'alt row 1', '', '']);

      buffer.write('\x1b[?1049l');
      const normalReplayed = await replayIntoFreshTerminal(await buffer.serialize(), 10, 4);
      expect(replayedRows(normalReplayed)).toEqual(['normal tex', 't here', 'next', '']);

      buffer.dispose();
      altReplayed.dispose();
      normalReplayed.dispose();
    });
  });
});
