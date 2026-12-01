import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { AgentOutputTracker } from '../../src/main/pty/lifecycle/agent-output-tracker';
import { findSpawnHandoffClear } from '../../src/main/pty/buffer/spawn-handoff';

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
interface RecordedCell {
  shell: 'pwsh7' | 'powershell51' | 'cmd';
  conpty: 'inbox' | 'bundled';
  chunks: string[];
}

const fixture = JSON.parse(
  readFileSync(path.join(__dirname, '..', 'fixtures', 'conpty-win10-handoff.json'), 'utf8'),
) as { osRelease: string; cells: RecordedCell[] };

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
});
