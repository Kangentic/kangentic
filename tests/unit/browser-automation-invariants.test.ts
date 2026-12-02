/**
 * Drift guards for the shipped browser-automation surface (see
 * .claude/rules/browser-automation-driver.md):
 *
 *  1. SINGLE CDP DRIVER - every `webContents.debugger.*` call goes through the
 *     one shipped module `src/main/browser/cdp/cdp.ts`. A second copy would let
 *     the two consumers (the user-facing browser-pane driver and the dev-only
 *     inspection bridge) diverge.
 *
 *  2. SHIPPED STAYS SHIPPED - the shipped browser-automation code must never
 *     import the dev-only `src/devtools/` tree (which is build-excluded from
 *     production via __KANGENTIC_DEV__). A prod -> dev import would drag dev
 *     tooling into the product bundle.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = fileURLToPath(new URL('../../src', import.meta.url));

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function relative(file: string): string {
  return path.relative(SRC_DIR, file).split(path.sep).join('/');
}

describe('browser-automation invariants', () => {
  const allFiles = walk(SRC_DIR);

  it('routes every CDP debugger call through the single shipped driver', () => {
    const offenders = allFiles.filter((file) => {
      if (relative(file) === 'main/browser/cdp/cdp.ts') return false;
      return /\.debugger\.(sendCommand|attach|detach|on|removeListener)\b/.test(
        fs.readFileSync(file, 'utf-8'),
      );
    });
    expect(offenders.map(relative)).toEqual([]);
  });

  it('keeps the shipped browser-automation code free of src/devtools imports', () => {
    const shipped = allFiles.filter((file) => {
      const rel = relative(file);
      return (
        rel.startsWith('main/browser/') ||
        rel === 'main/agent/mcp-http/browser-tools.ts' ||
        rel === 'main/agent/mcp-http/tool-result.ts'
      );
    });
    const offenders = shipped.filter((file) =>
      /(from|require\()\s*['"][^'"]*devtools[^'"]*['"]/.test(fs.readFileSync(file, 'utf-8')),
    );
    expect(offenders.map(relative)).toEqual([]);
  });

  it('guards every page-acting CDP send in cdp.ts with assertMayActOnPage', () => {
    // Task #1290: an observe-tier tool takes no lock from the user, which is
    // only safe while an observe body sends nothing that acts on the page. The
    // input primitives refuse under observe through `assertMayActOnPage`, and
    // this scan makes a NEW input or scroll send in cdp.ts take the same guard:
    // its enclosing top-level function must call it before the send.
    const content = fs.readFileSync(path.join(SRC_DIR, 'main/browser/cdp/cdp.ts'), 'utf-8');
    // `\r?\n`, so a CRLF checkout strips comments exactly as an LF one does.
    const lines = content.split(/\r?\n/);
    const lineStarts: number[] = [];
    let offset = 0;
    for (const line of lines) {
      lineStarts.push(offset);
      offset += line.length + 1;
    }
    const normalized = lines.join('\n');
    const lineOfOffset = (position: number): number => {
      let lineIndex = 0;
      while (lineIndex + 1 < lineStarts.length && lineStarts[lineIndex + 1] <= position) lineIndex++;
      return lineIndex;
    };
    // Matched over the whole file, so a send whose method name sits on the
    // line after `sendCommand(` is still found.
    const pageActingSend = /sendCommand\(\s*['"](Input\.[A-Za-z]+|DOM\.scrollIntoViewIfNeeded)['"]/g;
    // A top-level function declaration or a top-level arrow bound to a const.
    const functionStart = /^(?:export\s+)?(?:(?:async\s+)?function\s+([A-Za-z0-9_]+)|const\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s*)?\()/;
    const functionStarts = lines.flatMap((line, index) => {
      const start = functionStart.exec(line);
      return start ? [{ name: start[1] ?? start[2], startLine: index }] : [];
    });
    const sends: string[] = [];
    const unguarded: string[] = [];
    for (const send of normalized.matchAll(pageActingSend)) {
      const sendLine = lineOfOffset(send.index);
      const owner = functionStarts.filter((start) => start.startLine <= sendLine).at(-1);
      const label = `${owner?.name ?? '(top level)'} sends ${send[1]} at line ${sendLine + 1}`;
      sends.push(label);
      // Comments stripped, so a commented-out guard does not count as one.
      const body = owner
        ? lines.slice(owner.startLine, sendLine).map((bodyLine) => bodyLine.replace(/\/\/.*$/, '')).join('\n')
        : '';
      if (!/\bassertMayActOnPage\(/.test(body)) unguarded.push(label);
    }
    // The three Input sends and the scroll that exist today, so a scan that
    // stopped matching cannot pass on an empty list.
    expect(sends.length).toBeGreaterThanOrEqual(4);
    expect(unguarded).toEqual([]);
  });
});
