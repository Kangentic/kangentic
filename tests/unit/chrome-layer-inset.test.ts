/**
 * The app rail is chrome, like the title bar: nothing covers it. A layer that
 * fills the window under the title bar (a page such as Agent Monitor, a window
 * layer, the Command Terminal, a maximized dialog) is `fixed`, and it has to
 * start at the rail's right edge (`BESIDE_RAIL_CLASS` in
 * `components/layout/app-chrome.ts`), never at the window's.
 *
 * What a user loses if this goes: a new page or layer written as
 * `fixed left-0 right-0 top-10 ...`, the shape every one of them had before the
 * rail, renders over the rail. The rail's items are then unreachable while that
 * layer is up, and nothing else fails, because the layer still fills the window
 * and every other assertion about it holds.
 *
 * This is a convention across files, so it reads source text. The UI tier
 * (`tests/ui/app-rail.spec.ts`) proves the layers that exist today leave the
 * rail clickable; this is what catches the next one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_RAIL_WIDTH_CLASS, APP_RAIL_WIDTH_PX, BESIDE_RAIL_CLASS, PAGE_SLIDE_CLASS } from '../../src/renderer/components/layout/app-chrome';

const rendererRoot = path.join(__dirname, '../../src/renderer');

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(fullPath));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

/**
 * A class string that puts a layer under the title bar (`top-10`) and against
 * the window's left edge (`left-0` or `inset-x-0`). Both tokens have to sit in
 * the same quoted or template string: a detached window's layer passes its
 * `left-0` as a prop of its own, which is the one legitimate way to say it,
 * since that window has no rail.
 */
function findWindowEdgeLayers(source: string): string[] {
  const offenders: string[] = [];
  const stringPattern = /(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
  for (const match of source.matchAll(stringPattern)) {
    const text = match[2];
    const tokens = text.split(/\s+/);
    if (!tokens.includes('top-10')) continue;
    if (tokens.includes('left-0') || tokens.includes('inset-x-0')) offenders.push(text);
  }
  return offenders;
}

describe('a layer under the title bar starts at the app rail', () => {
  it('finds a layer written against the window edge, so the scan cannot pass vacuously', () => {
    expect(findWindowEdgeLayers('const a = "fixed left-0 right-0 top-10 bottom-9 z-[42]";')).toHaveLength(1);
    expect(findWindowEdgeLayers("backdropPositionClass: 'inset-x-0 top-10 bottom-9',")).toHaveLength(1);
    expect(findWindowEdgeLayers('className={`fixed left-0 right-0 top-10 ${bottom} z-40`}')).toHaveLength(1);
    // The rail's own edge, a layer not under the title bar, and a host-supplied edge all pass.
    expect(findWindowEdgeLayers('const a = `fixed ${BESIDE_RAIL_CLASS} right-0 top-10 bottom-9`;')).toHaveLength(0);
    expect(findWindowEdgeLayers("const a = 'fixed inset-0 z-50';")).toHaveLength(0);
    expect(findWindowEdgeLayers('<MonitorDetailLayer leftInsetClass="left-0" />')).toHaveLength(0);
  });

  it('no renderer file pins a layer under the title bar to the window edge', () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles(rendererRoot)) {
      for (const text of findWindowEdgeLayers(fs.readFileSync(file, 'utf8'))) {
        offenders.push(`${path.relative(rendererRoot, file)}: "${text}"`);
      }
    }
    expect(offenders, 'use BESIDE_RAIL_CLASS (components/layout/app-chrome.ts) for the left edge').toEqual([]);
  });

  it('a page beside the rail slides out from the rail, clipped at it', () => {
    // A page that slides in with the panel motion and sits beside the rail has to
    // turn the slide round and clip it. Without the first it crosses the window
    // from the right, toward the rail item that opened it. Without the second it
    // passes over the rail on its way in.
    const css = fs.readFileSync(path.join(rendererRoot, 'index.css'), 'utf8');
    expect(css).toMatch(/@keyframes settings-panel-in\s*\{\s*from\s*\{\s*transform:\s*translateX\(var\(--panel-slide-from, 100%\)\)/);
    expect(PAGE_SLIDE_CLASS).toBe('[--panel-slide-from:-100%]');
    const pages: string[] = [];
    const offenders: string[] = [];
    for (const file of listSourceFiles(rendererRoot)) {
      const source = fs.readFileSync(file, 'utf8');
      if (!/variant:\s*'panel'/.test(source) || !source.includes('BESIDE_RAIL_CLASS')) continue;
      pages.push(path.basename(file));
      if (!source.includes('${PAGE_SLIDE_CLASS}') || !source.includes('${PAGE_SHELL_CLASS}')) {
        offenders.push(path.relative(rendererRoot, file));
      }
    }
    // The four pages the rail opens, so the scan cannot pass on an empty list.
    expect(pages.sort()).toEqual(['AnnouncementsPage.tsx', 'KnowledgeGraphPage.tsx', 'MonitorPage.tsx', 'StatsPage.tsx']);
    expect(offenders, 'add PAGE_SHELL_CLASS to the shell and PAGE_SLIDE_CLASS to the sliding element').toEqual([]);
  });

  it('the rail width, its class and the layers edge are one number', () => {
    // Tailwind's spacing unit is 4px, so w-16 and left-16 are both 64px.
    expect(APP_RAIL_WIDTH_CLASS).toBe(`w-${APP_RAIL_WIDTH_PX / 4}`);
    expect(BESIDE_RAIL_CLASS).toBe(`left-${APP_RAIL_WIDTH_PX / 4}`);
  });

  it('the minimum window width leaves the board toolbar its floor beside the rail and a full project panel', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../src/main/index.ts'), 'utf8');
    const minWidth = Number(/minWidth:\s*(\d+)/.exec(main)?.[1]);
    // 400 = the project panel's maximum, border included. Its drag handle is laid
    // over the edge and takes no width. 495 = the toolbar width the collapse
    // ladder was sized against.
    expect(minWidth - APP_RAIL_WIDTH_PX - 400).toBeGreaterThanOrEqual(495);
  });
});
