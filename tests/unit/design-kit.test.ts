/**
 * The design kit (#1488): the app's stylesheet and markup kept as searchable files, one kit per
 * project, refreshed when the app's styles change, and copied into a task's drawing folder in the
 * two parts a save keeps and leaves out. Run against real folders on disk.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import { copyKitInto, kitAnswer, pageSlug, parseKitRecord, withoutUnusedKit, writeDesignKit, type KitCapture } from '../../src/main/artifacts/local/design-kit';
import { DESIGN_KIT_FOLDER } from '../../src/main/artifacts/local/kit-folders';
import { markupLines } from '../../src/main/artifacts/local/markup-lines';
import { oneRulePerLine, type PageKit } from '../../src/main/artifacts/local/page-serializer';
import { CANVAS_SHEET_FILE, withCanvasSheet, writeCanvasSheet } from '../../src/main/artifacts/local/canvas-sheet';
import { readLocalSource } from '../../src/main/artifacts/local/artifact-source-files';
import { wireframeLine } from '../../src/main/artifacts/local/artifact-messages';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'design-kit-test-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function pageKit(styles: string, fragments: (string | null)[] = []): PageKit {
  return {
    styles,
    page: '<!doctype html>\n<html\n><body\n><main class="board"\n>Board</main\n></body\n></html\n>',
    fragments,
    assets: new Map([['0123456789abcdef.woff2', Buffer.from('font bytes')]]),
  };
}

function capture(url: string, kit: PageKit, picks: KitCapture['picks']): KitCapture {
  return { url, kit, picks };
}

const kitFolder = () => path.join(root, '.kangentic', DESIGN_KIT_FOLDER);
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), 'utf8');

describe('markupLines', () => {
  it('breaks only inside tags, so taking the breaks out gives back the page byte for byte', () => {
    const html = '<!doctype html><html><head><style>a > b { color: red }</style></head><body><p class="a">One <b>two</b> three</p><img src="x.png" alt="a > b"><svg><path d="M0 0"/></svg><textarea>x > y</textarea><!-- a > b --></body></html>';
    const lines = markupLines(html);
    expect(lines.split('\n').length).toBeGreaterThan(10);
    expect(lines.replace(/\n(\/?>)/g, '$1')).toBe(html);
    // No break lands in text, in a style or textarea's raw text, in a quoted value or in a comment.
    expect(lines).toContain('>One <b');
    expect(lines).toContain('a > b { color: red }');
    expect(lines).toContain('alt="a > b"');
    expect(lines).toContain('x > y');
    expect(lines).toContain('<!-- a > b -->');
    // A self-closing tag keeps its slash against the angle bracket.
    expect(lines).toContain('<path d="M0 0"\n/>');
  });
});

describe('oneRulePerLine', () => {
  it('puts each rule on a line of its own and leaves a brace inside a string alone', () => {
    const css = '.a{color:red}.b{content:"}"}@media (width>1px){.c{color:blue}}';
    const lines = oneRulePerLine(css);
    expect(lines.split('\n').filter((line) => line.trim() !== '')).toEqual(['.a{color:red}', '.b{content:"}"}', '@media (width>1px){.c{color:blue}', '}']);
  });
});

describe('pageSlug', () => {
  it('names a page after its path and an app\'s hash route', () => {
    expect(pageSlug('http://localhost:5173/')).toBe('index');
    expect(pageSlug('http://localhost:5173/demo/stage.html')).toBe('demo-stage');
    expect(pageSlug('http://localhost:5173/#/settings/agents')).toBe('settings-agents');
    expect(pageSlug('not a url')).toBe('index');
  });
});

describe('writeDesignKit', () => {
  it('writes the stylesheet, the page, each fragment that matched and the record, and names one that did not', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const result = await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div class="card"\n>Card</div\n>', null]), [
      { name: 'card', selector: '.card' },
      { name: 'missing', selector: '.nothing' },
    ]), new Date('2026-12-17T10:00:00.000Z'));
    expect(read(kitFolder(), 'styles.css')).toBe('.a{color:red}');
    expect(read(kitFolder(), 'pages', 'board.html')).toContain('<main class="board"');
    expect(read(kitFolder(), 'fragments', 'card.html')).toContain('<div class="card"');
    expect(fs.existsSync(path.join(kitFolder(), 'fragments', 'missing.html'))).toBe(false);
    expect(fs.readdirSync(path.join(kitFolder(), 'assets'))).toEqual(['0123456789abcdef.woff2']);
    expect(result.missed).toEqual([{ name: 'missing', selector: '.nothing' }]);
    const record = parseKitRecord(fs.readFileSync(path.join(kitFolder(), 'kit.json')));
    expect(record).toMatchObject({ url: 'http://localhost:5173/board', capturedAt: '2026-12-17T10:00:00.000Z', pages: { board: 'http://localhost:5173/board' }, fragments: { card: { selector: '.card', page: 'board' } } });
  });

  it('keeps earlier pages and fragments while the styles are the same, and clears them when the styles changed', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]));
    const same = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.a{color:red}', ['<nav>Tabs</nav>']), [{ name: 'tabs', selector: 'nav' }]));
    expect(same.stylesChanged).toBe(false);
    expect(fs.readdirSync(path.join(kitFolder(), 'pages')).sort()).toEqual(['board.html', 'settings.html']);
    expect(fs.readdirSync(path.join(kitFolder(), 'fragments')).sort()).toEqual(['card.html', 'tabs.html']);
    expect(kitAnswer(same, '/work/drawings/task')).toContain('Kept from earlier captures with the same styles: pages/board, fragments/card.');

    const changed = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.a{color:blue}', ['<nav>Tabs</nav>']), [{ name: 'tabs', selector: 'nav' }]));
    expect(changed.stylesChanged).toBe(true);
    expect(changed.dropped).toEqual(['card']);
    expect(fs.readdirSync(path.join(kitFolder(), 'pages'))).toEqual(['settings.html']);
    expect(fs.readdirSync(path.join(kitFolder(), 'fragments'))).toEqual(['tabs.html']);
    const answer = kitAnswer(changed, '/work/drawings/task');
    expect(answer).toContain('The app\'s styles changed since the kit was captured');
    expect(answer).toContain('card (.card)');
    // Every answer asks for sample text, and never carries a file's contents.
    expect(answer).toContain('sample text');
    expect(answer).not.toContain('color:blue');
  });
});

describe('copyKitInto', () => {
  it('puts what a board links in kit/ and the markup in kit-markup/, which a save leaves out', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture('http://localhost:5173/board', pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]));
    const drawings = localArtifactFs(root, 'drawings');
    const taskFolder = path.join(drawings.root, 'task-1');
    fs.mkdirSync(path.join(taskFolder, 'kit-markup', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'kit-markup', 'pages', 'stale.html'), 'old');
    await copyKitInto(kitFs, drawings, taskFolder);
    expect(read(taskFolder, 'kit', 'styles.css')).toBe('.a{color:red}');
    expect(fs.readdirSync(path.join(taskFolder, 'kit', 'assets'))).toEqual(['0123456789abcdef.woff2']);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'pages'))).toEqual(['board.html']);
    expect(fs.existsSync(path.join(taskFolder, 'kit', 'kit.json'))).toBe(false);

    fs.writeFileSync(path.join(taskFolder, 'board.html'), '<link rel="stylesheet" href="kit/styles.css">');
    const saved = (await readLocalSource(taskFolder)).map((file) => file.path).sort();
    expect(saved).toEqual(['board.html', 'kit/assets/0123456789abcdef.woff2', 'kit/styles.css']);
  });
});

describe('withoutUnusedKit', () => {
  const file = (filePath: string, text = '') => ({ path: filePath, bytes: Buffer.from(text) });

  it('keeps the kit\'s stylesheet and what it or a board names, and leaves out a captured picture no board draws', () => {
    const kept = withoutUnusedKit([
      file('board.html', '<link rel="stylesheet" href="kit/styles.css"><img src="kit/assets/aaaa.svg">'),
      file('kit/styles.css', '@font-face{src:url("assets/bbbb.woff2")}'),
      file('kit/assets/aaaa.svg'),
      file('kit/assets/bbbb.woff2'),
      file('kit/assets/cccc.png'),
    ]).map((entry) => entry.path);
    expect(kept).toEqual(['board.html', 'kit/styles.css', 'kit/assets/aaaa.svg', 'kit/assets/bbbb.woff2']);
  });

  it('leaves the whole kit out when no board links its stylesheet', () => {
    const kept = withoutUnusedKit([
      file('report.html', '<h1>Report</h1>'),
      file('kit/styles.css', '@font-face{src:url("assets/bbbb.woff2")}'),
      file('kit/assets/bbbb.woff2'),
    ]).map((entry) => entry.path);
    expect(kept).toEqual(['report.html']);
  });
});

describe('the canvas sheet', () => {
  it('is written only when the copy in the folder differs', async () => {
    const drawings = localArtifactFs(root, 'drawings');
    const folder = path.join(drawings.root, 'task-1');
    const sheet = await writeCanvasSheet(drawings, folder);
    const firstWrite = fs.statSync(sheet).mtimeMs;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    await writeCanvasSheet(drawings, folder);
    expect(fs.statSync(sheet).mtimeMs).toBe(firstWrite);
    fs.writeFileSync(sheet, '/* changed */');
    await writeCanvasSheet(drawings, folder);
    expect(read(sheet)).toContain('kng-board');
  });

  it('is added to a save wherever a board links it and the folder holds none, and a copy of its own is kept', () => {
    const linked = withCanvasSheet([{ path: 'boards/a.html', bytes: Buffer.from(`<link rel="stylesheet" href="../${CANVAS_SHEET_FILE}?v=2">`) }]);
    expect(linked.map((file) => file.path)).toEqual(['boards/a.html', CANVAS_SHEET_FILE]);
    const own = { path: CANVAS_SHEET_FILE, bytes: Buffer.from('/* mine */') };
    expect(withCanvasSheet([{ path: 'a.html', bytes: Buffer.from(`<link href="${CANVAS_SHEET_FILE}">`) }, own])).toHaveLength(2);
    expect(withCanvasSheet([{ path: 'a.html', bytes: Buffer.from('<link href="https://example.com/kangentic-canvas.css">') }])).toHaveLength(1);
  });
});

describe('the wireframe line', () => {
  it('names each wireframe board by letter and title, and asks for a pick on one drawn real', () => {
    expect(wireframeLine([])).toBeNull();
    const line = wireframeLine([{ index: 0, title: 'Layout' }, { index: 2, title: 'Steps' }]);
    expect(line).toContain('Boards A "Layout" and C "Steps" are wireframes.');
    expect(line).toContain('draw the pick real in this version');
  });
});
