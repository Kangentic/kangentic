import { describe, it, expect } from 'vitest';
import fixture from '../fixtures/conpty-win10-handoff.json';
import { AgentOutputTracker } from '../../src/main/pty/lifecycle/agent-output-tracker';
import { findSpawnHandoffClear, hasPrintableOutput, spawnClearShapeOf } from '../../src/main/pty/buffer/spawn-handoff';
import launchCaptures from '../fixtures/launch-output-captures.json';
import conptyFailures from '../fixtures/conpty-cmd-failures.json';

/**
 * Windows 10's inbox ConPTY (conhost 10.0.19041.x) sends a shell's clear as a blank repaint:
 * cursor-home, then `\x1b[K\r\n` on every row, then `\x1b[K\x1b[H`. It sends no `\x1b[2J` or
 * `\x1b[3J`, and it keeps `\x1b[?1049h` to itself. A launch there never showed its agent had
 * started (Sentry DESKTOP-2J, DESKTOP-4J). The fixture is the stream of
 * `scripts/probe-conpty-handoff-shape.js` on Windows 10 LTSC 2021 (19044), each shell typing the
 * app's real clear prelude in front of a stub agent, chunked as node-pty delivered it, through the
 * stub's first line. The bundled cells (`useConptyDll: true`) are the control: that host sends
 * `\x1b[H\x1b[2J\x1b[3J` as Windows 11 does.
 */
describe('the spawn handoff on Windows 10 ConPTY (10.0.19044)', () => {
  for (const cell of fixture.cells) {
    it(`fires on the agent's first line and on nothing the shell drew before it (${cell.shell}, ${cell.conpty} host)`, () => {
      const tracker = new AgentOutputTracker();
      const fired = cell.chunks.map((chunk) => tracker.consume('s1', chunk));
      const expected = cell.chunks.map((_chunk, index) => index === cell.chunks.length - 1);
      expect(fired).toEqual(expected);
      expect(cell.chunks.at(-1)).toContain('STUB AGENT MAIN SCREEN');
    });
  }

  it('does not take a repaint whose cursor ends off the home position', () => {
    // Windows 11's cmd frame for `cls` before the clear lands: blank rows, cursor on row 6.
    const banner = 'Microsoft Windows [Version 10.0.0]\r\nC:\\Users\\dev\\project>';
    const repaint = '\x1b[?25l\x1b[H' + '\x1b[K\r\n'.repeat(29) + '\x1b[K\x1b[6;1H';
    expect(findSpawnHandoffClear(banner + repaint, false)).toBeNull();
  });

  it('does not take a repaint that keeps the prompt on the first row', () => {
    const repaint = '\x1b[?25l\x1b[HPS C:\\Users\\dev\\project> \x1b[K\r\n' + '\x1b[K\r\n'.repeat(28) + '\x1b[K\x1b[1;27H';
    expect(findSpawnHandoffClear('PS C:\\Users\\dev\\project> ' + repaint, false)).toBeNull();
  });

  it('does not take a blank repaint before the shell printed anything', () => {
    const startup = '\x1b[2J\x1b[m\x1b[H\x1b[?25l' + '\x1b[K\r\n'.repeat(4) + '\x1b[K\x1b[H\x1b[?25h';
    expect(findSpawnHandoffClear(startup, false)).toBeNull();
  });

  describe('the blank row run length', () => {
    const prompt = 'PS C:\\Users\\dev\\project> ';
    const blankRow = '\x1b[K\r\n';
    const close = '\x1b[K\x1b[H';

    it('takes three blank rows plus the home, and leaves two', () => {
      expect(findSpawnHandoffClear(prompt + blankRow.repeat(2) + close, false)).toBeNull();
      expect(findSpawnHandoffClear(prompt + blankRow.repeat(3) + close, false)).toEqual({
        index: prompt.length,
        length: 3 * blankRow.length + close.length,
      });
    });

    it('breaks the run on a row with another escape between the erase and the line break', () => {
      const brokenRow = '\x1b[K\x1b[m\r\n';
      expect(findSpawnHandoffClear(prompt + blankRow.repeat(2) + brokenRow + close, false)).toBeNull();
      expect(findSpawnHandoffClear(prompt + blankRow + brokenRow + blankRow + close, false)).toBeNull();
    });
  });

  describe('spawnClearShapeOf', () => {
    const prompt = 'PS C:\\Users\\dev\\project> ';
    const blankRow = '\x1b[K\r\n';

    it('says none for ConPTY\'s escape-only startup with blank rows and no printable text before them', () => {
      expect(spawnClearShapeOf('\x1b[2J\x1b[m\x1b[H\x1b[?25l' + blankRow.repeat(4))).toBe('none');
    });

    it('says row_erases for three blank rows after printable output with no home, and none for two', () => {
      expect(spawnClearShapeOf(prompt + blankRow.repeat(3) + 'text')).toBe('row_erases');
      expect(spawnClearShapeOf(prompt + blankRow.repeat(2) + 'text')).toBe('none');
    });

    // Windows 10's startup can draw blank rows before any text, and the clear's own run
    // comes later. Judging only the first run would report no clear at all.
    it('says row_erases for a run after printable output when an earlier run had none before it', () => {
      const startupRows = '\x1b[2J\x1b[m\x1b[H\x1b[?25l' + blankRow.repeat(4);
      expect(spawnClearShapeOf(startupRows + prompt + blankRow.repeat(3) + 'text')).toBe('row_erases');
    });

    it('lets a handoff win over a blank row run that has no home', () => {
      expect(spawnClearShapeOf(prompt + blankRow.repeat(5) + 'text\x1b[3J')).toBe('ed3');
      expect(spawnClearShapeOf(prompt + blankRow.repeat(5) + 'text\x1b[2J')).toBe('ed2');
    });

    it('says blank_repaint for the recorded Windows 10 pwsh7 inbox stream', () => {
      const inboxCell = fixture.cells.find((cell) => cell.shell === 'pwsh7' && cell.conpty === 'inbox');
      if (!inboxCell) throw new Error('test setup: pwsh7 inbox cell missing from the fixture');
      expect(spawnClearShapeOf(inboxCell.chunks.join(''))).toBe('blank_repaint');
    });
  });

  // Documented in spawn-handoff.ts under "Known misses": no consumer carries a blank row run
  // across chunks. Pinned on purpose, so carrying runs across chunks is a deliberate change that
  // updates this test, and the tracker, the overlay and the strip move together.
  it('known miss: a blank repaint cut mid-run into two chunks never fires the tracker on the agent line', () => {
    const inboxCell = fixture.cells.find((cell) => cell.shell === 'pwsh7' && cell.conpty === 'inbox');
    if (!inboxCell) throw new Error('test setup: pwsh7 inbox cell missing from the fixture');
    const repaintChunkIndex = inboxCell.chunks.findIndex((chunk) => chunk.includes('\x1b[K\x1b[H'));
    const repaintChunk = inboxCell.chunks[repaintChunkIndex];
    // Cut between two rows, leaving only two rows and the home in the second piece. Any cut
    // that leaves three or more rows plus the home in one piece still matches there.
    const lastRowStart = repaintChunk.lastIndexOf('\x1b[K\r\n');
    const rowBoundary = repaintChunk.lastIndexOf('\x1b[K\r\n', lastRowStart - 1);
    expect(rowBoundary).toBeGreaterThan(0);
    expect(findSpawnHandoffClear(repaintChunk.slice(rowBoundary), true)).toBeNull();
    expect(findSpawnHandoffClear(repaintChunk.slice(0, rowBoundary), true)).toBeNull();
    const splitChunks = [
      ...inboxCell.chunks.slice(0, repaintChunkIndex),
      repaintChunk.slice(0, rowBoundary),
      repaintChunk.slice(rowBoundary),
      ...inboxCell.chunks.slice(repaintChunkIndex + 1),
    ];

    const tracker = new AgentOutputTracker();
    const fired = splitChunks.map((chunk) => tracker.consume('s1', chunk));
    expect(fired).not.toContain(true);
  });

  // Windows 11's ConPTY draws Clear-Host's rows ahead of its ED3, so these recorded
  // PowerShell launches (build 26300) take the blank repaint: it is their own clear.
  const windows11PowerShellCaptures = ['pwsh7MissingHead', 'powershell51MissingHead', 'pwsh7SplitLine', 'powershell51SplitLine'] as const;

  it.each(windows11PowerShellCaptures)('takes Windows 11\'s Clear-Host rows as the clear its ED3 closes (%s)', (name) => {
    const raw = launchCaptures[name];
    const handoff = findSpawnHandoffClear(raw, false);
    if (!handoff) throw new Error('test setup: the capture holds no handoff');
    expect(spawnClearShapeOf(raw)).toBe('blank_repaint');
    const afterRows = raw.slice(handoff.index + handoff.length);
    const erase = afterRows.indexOf('\x1b[3J');
    expect(erase).toBeGreaterThanOrEqual(0);
    expect(hasPrintableOutput(afterRows.slice(0, erase))).toBe(false);
  });

  it('never takes the blank repaint shape from POSIX or other recorded launch output', () => {
    const excluded = new Set<string>(windows11PowerShellCaptures);
    // The PowerShell launches recorded for `other_from` (DESKTOP-4Z) come from the same
    // Windows 11 ConPTY, so they take its blank repaint too. The Linux pwsh ones do not.
    const windowsPowerShellLaunch = /^(?:pwsh7|powershell51)/;
    const streams: string[] = [];
    for (const capture of [launchCaptures, conptyFailures]) {
      for (const [name, value] of Object.entries(capture)) {
        if (typeof value === 'string' && !excluded.has(name) && !windowsPowerShellLaunch.test(name)) streams.push(value);
      }
    }
    let matched = 0;
    for (const raw of streams) {
      const handoff = findSpawnHandoffClear(raw, false);
      if (!handoff) continue;
      matched += 1;
      expect(['\x1b[2J', '\x1b[3J']).toContain(raw.slice(handoff.index, handoff.index + 4));
    }
    expect(matched).toBeGreaterThan(0);
  });
});
