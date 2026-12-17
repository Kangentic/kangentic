/**
 * The design kit (#1488): the app's stylesheet and markup kept as searchable files, one kit per
 * project, refreshed when the app's styles change, and copied into a task's drawing folder in the
 * two parts a save keeps and leaves out. Run against real folders on disk.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { Session } from 'electron';
import { localArtifactFs, type ArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import {
  FRAGMENT_NAME, copyKitInto, designKitLineFor, kitAnswer, pageSlug, parseKitRecord, withKitLock, withoutUnusedKit, writeDesignKit,
  type KitCapture, type KitRecord,
} from '../../src/main/artifacts/local/design-kit';
import { DESIGN_KIT_FOLDER } from '../../src/main/artifacts/local/kit-folders';
import { markupLines } from '../../src/main/artifacts/local/markup-lines';
import { isSerializedPage, kitFromPage, oneRulePerLine, type PageKit, type SerializedPage } from '../../src/main/artifacts/local/page-serializer';
import { CANVAS_SHEET_FILE, withCanvasSheet, writeCanvasSheet } from '../../src/main/artifacts/local/canvas-sheet';
import { readLocalSource } from '../../src/main/artifacts/local/artifact-source-files';
import { buildBriefMessage, buildEditMessage, buildNotesMessage, wireframeLine } from '../../src/main/artifacts/local/artifact-messages';
import { LocalArtifactRefusal, type ArtifactFileInput } from '../../src/main/artifacts/local/local-artifact-store';
import { MAX_ARTIFACT_FILE_BYTES } from '../../src/shared/artifacts/local-artifacts';
import type { LocalArtifact } from '../../src/shared/types';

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
    // The agent is told, or it looks for a file that was never written.
    expect(kitAnswer(result, '/work/drawings/task')).toContain('Matched nothing on this page: missing (.nothing).');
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
    const writes: string[] = [];
    const counting: ArtifactFs = { ...drawings, writeFile: async (filePath, bytes) => { writes.push(filePath); return drawings.writeFile(filePath, bytes); } };
    const sheet = await writeCanvasSheet(counting, folder);
    expect(writes).toEqual([sheet]);
    await writeCanvasSheet(counting, folder);
    expect(writes).toHaveLength(1);
    fs.writeFileSync(sheet, '/* changed */');
    await writeCanvasSheet(counting, folder);
    expect(writes).toHaveLength(2);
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

  it('reads one board in the singular and several as a list with "and" before the last', () => {
    expect(wireframeLine([{ index: 0, title: 'Layout' }])?.startsWith('Board A "Layout" is a wireframe.')).toBe(true);
    expect(wireframeLine([{ index: 0, title: 'x' }, { index: 1, title: 'y' }, { index: 3, title: 'z' }])?.startsWith('Boards A "x", B "y" and D "z" are wireframes.')).toBe(true);
  });
});

const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('FRAGMENT_NAME', () => {
  it('accepts a plain name up to 48 characters and refuses anything that is no safe file stem or is a Windows device name', () => {
    for (const name of ['task-card', 'a', 'a'.repeat(48), 'console', 'com10', 'lpt10']) expect(FRAGMENT_NAME.test(name), name).toBe(true);
    for (const name of ['a'.repeat(49), '-a', 'a/b', 'a.b', '../x', 'Card', '', 'con', 'nul', 'aux', 'prn', 'com1', 'lpt9']) expect(FRAGMENT_NAME.test(name), name).toBe(false);
  });
});

describe('pageSlug and Windows device names', () => {
  it('gives a page at a device name a -page suffix and leaves a longer name alone', () => {
    expect(pageSlug('http://localhost:5173/con')).toBe('con-page');
    expect(pageSlug('http://localhost:5173/aux/')).toBe('aux-page');
    expect(pageSlug('http://localhost:5173/console')).toBe('console');
  });
});

describe('parseKitRecord', () => {
  const valid: KitRecord = {
    url: 'http://localhost:5173/', capturedAt: '2026-12-17T10:00:00.000Z', stylesHash: 'abc',
    pages: { index: 'http://localhost:5173/' }, fragments: { card: { selector: '.card', page: 'index' } },
  };
  const parse = (value: unknown) => parseKitRecord(Buffer.from(JSON.stringify(value)));

  it('round-trips a valid record', () => {
    expect(parse(valid)).toEqual(valid);
  });

  it('returns null for no bytes, bytes that are no JSON, a non-object, and each field of the wrong shape', () => {
    expect(parseKitRecord(null)).toBeNull();
    expect(parseKitRecord(Buffer.from('not json {'))).toBeNull();
    expect(parse([valid])).toBeNull();
    const { stylesHash: _omitted, ...withoutHash } = valid;
    expect(parse(withoutHash)).toBeNull();
    expect(parse({ ...valid, pages: { index: 4 } })).toBeNull();
    expect(parse({ ...valid, fragments: { card: 'x' } })).toBeNull();
    expect(parse({ ...valid, fragments: { card: { selector: '.card' } } })).toBeNull();
  });

  it('returns null for a pages or fragments key that is no plain file stem', () => {
    expect(parse({ ...valid, pages: { '../x': 'u' } })).toBeNull();
    expect(parse({ ...valid, pages: { A: 'u' } })).toBeNull();
    expect(parse({ ...valid, fragments: { '../x': { selector: 's', page: 'p' } } })).toBeNull();
    expect(parse({ ...valid, fragments: { A: { selector: 's', page: 'p' } } })).toBeNull();
  });
});

describe('writeDesignKit edge cases', () => {
  const board = 'http://localhost:5173/board';

  it('empties assets/ along with pages and fragments when the styles change', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{color:red}'), []));
    const oldAsset = path.join(kitFolder(), 'assets', '0123456789abcdef.woff2');
    expect(fs.existsSync(oldAsset)).toBe(true);
    const changed = pageKit('.a{color:blue}');
    changed.assets = new Map([['fedcba9876543210.woff2', Buffer.from('new font')]]);
    await writeDesignKit(kitFs, capture(board, changed, []));
    expect(fs.existsSync(oldAsset)).toBe(false);
    expect(fs.readdirSync(path.join(kitFolder(), 'assets'))).toEqual(['fedcba9876543210.woff2']);
  });

  it('clears pages/ on a capture after a kit.json that does not parse', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    fs.mkdirSync(path.join(kitFolder(), 'pages'), { recursive: true });
    fs.writeFileSync(path.join(kitFolder(), 'pages', 'old.html'), 'old');
    fs.writeFileSync(path.join(kitFolder(), 'kit.json'), 'garbage {');
    await writeDesignKit(kitFs, capture(board, pageKit('.a{color:red}'), []));
    expect(fs.readdirSync(path.join(kitFolder(), 'pages'))).toEqual(['board.html']);
  });

  it('refuses a fragment or a stylesheet past the file limit and writes nothing', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const tooLarge = 'a'.repeat(MAX_ARTIFACT_FILE_BYTES + 1);
    await expect(writeDesignKit(kitFs, capture(board, pageKit('.a{}', [tooLarge]), [{ name: 'big', selector: '.big' }]))).rejects.toBeInstanceOf(LocalArtifactRefusal);
    await expect(writeDesignKit(kitFs, capture(board, pageKit(tooLarge), []))).rejects.toBeInstanceOf(LocalArtifactRefusal);
    expect(fs.existsSync(path.join(kitFolder(), 'kit.json'))).toBe(false);
    expect(fs.existsSync(path.join(kitFolder(), 'styles.css'))).toBe(false);
  });

  it('leaves the header\'s own comment end as the only one in a fragment whose selector holds one', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{}', ['<div>x</div>']), [{ name: 'tricky', selector: 'a[title="-->"]' }]));
    const fragment = read(kitFolder(), 'fragments', 'tricky.html');
    expect(fragment.split('-->')).toHaveLength(2);
    expect(fragment.trimEnd().endsWith('</div>')).toBe(true);
  });

  it('reports the earlier page and fragment as kept, and not the ones it just took', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]));
    const second = await writeDesignKit(kitFs, capture('http://localhost:5173/settings', pageKit('.a{}', ['<nav>Tabs</nav>']), [{ name: 'tabs', selector: 'nav' }]));
    expect(second.keptPages).toEqual(['board']);
    expect(second.keptFragments).toEqual(['card']);
  });

  it('empties the record before it rewrites the folders when the styles change', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]));
    const before = parseKitRecord(fs.readFileSync(path.join(kitFolder(), 'kit.json')));
    expect(before?.stylesHash).toBe(createHash('sha256').update('.a{color:red}').digest('hex'));
    const failing: ArtifactFs = {
      ...kitFs,
      writeFile: async (filePath, bytes) => {
        if (filePath.replace(/\\/g, '/').includes('/fragments/')) throw new Error('disk gone');
        return kitFs.writeFile(filePath, bytes);
      },
    };
    await expect(writeDesignKit(failing, capture(board, pageKit('.a{color:blue}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]))).rejects.toThrow('disk gone');
    const after = parseKitRecord(fs.readFileSync(path.join(kitFolder(), 'kit.json')));
    expect(after).not.toBeNull();
    expect(after?.stylesHash).toBe(before?.stylesHash);
    expect(after?.pages).toEqual({});
    expect(after?.fragments).toEqual({});
  });
});

describe('copyKitInto edge cases', () => {
  const board = 'http://localhost:5173/board';
  const assetName = '0123456789abcdef.woff2';

  async function captured() {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    await writeDesignKit(kitFs, capture(board, pageKit('.a{color:red}', ['<div>Card</div>']), [{ name: 'card', selector: '.card' }]));
    const drawings = localArtifactFs(root, 'drawings');
    return { kitFs, drawings, taskFolder: path.join(drawings.root, 'task-1') };
  }

  it('copies only the pages and fragments kit.json names', async () => {
    const { kitFs, drawings, taskFolder } = await captured();
    fs.writeFileSync(path.join(kitFolder(), 'pages', 'stray.html'), 'stray page');
    fs.writeFileSync(path.join(kitFolder(), 'fragments', 'stray.html'), 'stray fragment');
    await copyKitInto(kitFs, drawings, taskFolder);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'pages'))).toEqual(['board.html']);
    expect(fs.readdirSync(path.join(taskFolder, 'kit-markup', 'fragments'))).toEqual(['card.html']);
  });

  it('does not write an asset the drawing folder already holds, and copies again when it holds one the kit lost', async () => {
    const { kitFs, drawings, taskFolder } = await captured();
    const assetWrites: string[] = [];
    const counting: ArtifactFs = {
      ...drawings,
      writeFile: async (filePath, bytes) => {
        if (filePath.endsWith(assetName)) assetWrites.push(filePath);
        return drawings.writeFile(filePath, bytes);
      },
    };
    await copyKitInto(kitFs, counting, taskFolder);
    expect(assetWrites).toHaveLength(1);
    await copyKitInto(kitFs, counting, taskFolder);
    expect(assetWrites).toHaveLength(1);

    fs.writeFileSync(path.join(taskFolder, 'kit', 'assets', 'gone.woff2'), 'lost from the kit');
    await copyKitInto(kitFs, counting, taskFolder);
    expect(fs.readdirSync(path.join(taskFolder, 'kit', 'assets'))).toEqual([assetName]);
    expect(assetWrites).toHaveLength(2);
  });

  it('keeps a file the agent put in kit/ and replaces kit-markup/ whole', async () => {
    const { kitFs, drawings, taskFolder } = await captured();
    fs.mkdirSync(path.join(taskFolder, 'kit'), { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'kit', 'mine.png'), 'mine');
    fs.mkdirSync(path.join(taskFolder, 'kit-markup'), { recursive: true });
    fs.writeFileSync(path.join(taskFolder, 'kit-markup', 'old.txt'), 'old');
    await copyKitInto(kitFs, drawings, taskFolder);
    expect(read(taskFolder, 'kit', 'mine.png')).toBe('mine');
    expect(fs.existsSync(path.join(taskFolder, 'kit-markup', 'old.txt'))).toBe(false);
    expect(fs.existsSync(path.join(taskFolder, 'kit', 'styles.css'))).toBe(true);
  });
});

describe('withKitLock', () => {
  it('runs two calls on one kit one after the other, and runs the second after the first failed', async () => {
    const kitFs = localArtifactFs(root, DESIGN_KIT_FOLDER);
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const first = withKitLock(kitFs, () => new Promise<void>((resolve) => {
      events.push('first-start');
      releaseFirst = () => { events.push('first-end'); resolve(); };
    }));
    const second = withKitLock(localArtifactFs(root, DESIGN_KIT_FOLDER), async () => { events.push('second-start'); });
    await flush();
    expect(events).toEqual(['first-start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first-start', 'first-end', 'second-start']);

    const failing = withKitLock(kitFs, async () => { throw new Error('boom'); });
    const after = withKitLock(kitFs, async () => 'ran');
    await expect(failing).rejects.toThrow('boom');
    await expect(after).resolves.toBe('ran');
  });

  it('runs calls on two different kits at the same time', async () => {
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'design-kit-other-'));
    try {
      const events: string[] = [];
      let releaseFirst: () => void = () => undefined;
      const first = withKitLock(localArtifactFs(root, DESIGN_KIT_FOLDER), () => new Promise<void>((resolve) => { events.push('first-start'); releaseFirst = resolve; }));
      const second = withKitLock(localArtifactFs(otherRoot, DESIGN_KIT_FOLDER), async () => { events.push('second-start'); });
      await flush();
      expect(events).toEqual(['first-start', 'second-start']);
      releaseFirst();
      await Promise.all([first, second]);
    } finally {
      fs.rmSync(otherRoot, { recursive: true, force: true });
    }
  });
});

describe('withoutUnusedKit edge cases', () => {
  const file = (filePath: string, text = '') => ({ path: filePath, bytes: Buffer.from(text) });
  const paths = (files: readonly ArtifactFileInput[]) => files.map((entry) => entry.path);

  it('links the kit from a CSS board, and from a nested board through ../', () => {
    expect(paths(withoutUnusedKit([file('board.css', '@import "kit/styles.css";'), file('kit/styles.css', 'a{}')]))).toEqual(['board.css', 'kit/styles.css']);
    expect(paths(withoutUnusedKit([file('boards/a.html', '<link rel="stylesheet" href="../kit/styles.css">'), file('kit/styles.css', 'a{}')]))).toEqual(['boards/a.html', 'kit/styles.css']);
  });

  it('drops an asset named only inside a longer asset name', () => {
    const kept = withoutUnusedKit([
      file('board.html', '<link href="kit/styles.css"><img src="kit/assets/aa.png">'),
      file('kit/styles.css', 'a{}'),
      file('kit/assets/aa.png'),
      file('kit/assets/a.png'),
    ]);
    expect(paths(kept)).toEqual(['board.html', 'kit/styles.css', 'kit/assets/aa.png']);
  });

  it('keeps a kit asset with no bytes when a board names it, and drops it when none does', () => {
    const copied = (filePath: string): ArtifactFileInput => ({ path: filePath, copyFrom: { place: 'local', path: `/mock/${filePath}`, size: 10 } });
    const named = withoutUnusedKit([file('board.html', '<link href="kit/styles.css"><img src="kit/assets/clip.png">'), file('kit/styles.css'), copied('kit/assets/clip.png')]);
    expect(paths(named)).toContain('kit/assets/clip.png');
    const unnamed = withoutUnusedKit([file('board.html', '<link href="kit/styles.css">'), file('kit/styles.css'), copied('kit/assets/clip.png')]);
    expect(paths(unnamed)).not.toContain('kit/assets/clip.png');
  });
});

describe('withCanvasSheet links', () => {
  const html = (filePath: string, href: string) => ({ path: filePath, bytes: Buffer.from(`<link rel="stylesheet" href="${href}">`) });

  it('adds nothing for a link that climbs out of the folder or starts at the root', () => {
    expect(withCanvasSheet([html('a.html', `../../${CANVAS_SHEET_FILE}`)])).toHaveLength(1);
    expect(withCanvasSheet([html('a.html', `/${CANVAS_SHEET_FILE}`)])).toHaveLength(1);
  });

  it('adds the sheet beside the folder a nested board links it in, and nothing for a link in a non-HTML file', () => {
    const added = withCanvasSheet([html('boards/a.html', `other/${CANVAS_SHEET_FILE}`)]);
    expect(added.map((entry) => entry.path)).toEqual(['boards/a.html', `boards/other/${CANVAS_SHEET_FILE}`]);
    expect(withCanvasSheet([{ path: 'notes.txt', bytes: Buffer.from(`href="${CANVAS_SHEET_FILE}"`) }])).toHaveLength(1);
  });
});

describe('the messages that carry the kit and the wireframes', () => {
  const artifact: LocalArtifact = {
    id: 'art-1', taskId: 'task-1', name: 'Board', kind: 'canvas', original: null,
    versions: [{ number: 1, savedAt: '2026-12-17T10:00:00.000Z', bytes: 1 }], nextVersion: 2,
    createdAt: '2026-12-17T10:00:00.000Z', updatedAt: '2026-12-17T10:00:00.000Z',
  };

  it('puts both lines in a notes message', () => {
    const message = buildNotesMessage(artifact, 1, [{ number: 1, text: 'Make it wider', board: null }], null, {
      wireframeBoards: [{ index: 1, title: 'Layout' }], designKit: 'KIT LINE FOR THE PROJECT',
    });
    expect(message).toContain('Board B "Layout" is a wireframe.');
    expect(message).toContain('KIT LINE FOR THE PROJECT');
  });

  it('names the kit in the message that asks for a first version from an Original', () => {
    expect(buildEditMessage(artifact, [], null, { designKit: 'KIT LINE FOR THE PROJECT' })).toContain('KIT LINE FOR THE PROJECT');
  });

  it('leads a brief message with the kit line', () => {
    expect(buildBriefMessage('Hello', { designKit: 'KIT LINE FOR THE PROJECT' })).toBe('KIT LINE FOR THE PROJECT\n\nHello');
    expect(buildBriefMessage('Hello')).toBe('Hello');
  });
});

describe('designKitLineFor', () => {
  it('names the page and the capture date for a project with a kit, and gives null for none', async () => {
    await writeDesignKit(localArtifactFs(root, DESIGN_KIT_FOLDER), capture('http://localhost:5173/board', pageKit('.a{}'), []), new Date('2026-12-17T10:00:00.000Z'));
    const line = await designKitLineFor(root);
    expect(line).toContain('http://localhost:5173/board');
    expect(line).toContain('2026-12-17');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'design-kit-bare-'));
    try {
      expect(await designKitLineFor(bare)).toBeNull();
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
    expect(await designKitLineFor(null)).toBeNull();
    expect(await designKitLineFor(undefined)).toBeNull();
  });
});

describe('markupLines with several raw-text blocks', () => {
  it('keeps the text of each style and script block unbroken, the second and later ones too', () => {
    const html = '<style>a > b{}</style><p>x</p><style>c > d{}</style><script>if (a < b && c > d) {}</script>';
    const lines = markupLines(html);
    expect(lines).toContain('a > b{}');
    expect(lines).toContain('c > d{}');
    expect(lines).toContain('if (a < b && c > d) {}');
    expect(lines.replace(/\n(\/?>)/g, '$1')).toBe(html);
  });
});

function serializedPage(overrides: Partial<SerializedPage> = {}): SerializedPage {
  return {
    html: '<html><body><p>Hi</p></body></html>', images: [], styles: [], attributeStyles: [], base: 'https://app.test/', loaded: null,
    fontRanges: [], title: 'App', width: 1000, ...overrides,
  };
}

describe('isSerializedPage fragments', () => {
  it('accepts fragments that are absent or strings and nulls, and refuses any other shape', () => {
    expect(isSerializedPage(serializedPage())).toBe(true);
    expect(isSerializedPage(serializedPage({ fragments: [null, 'a'] }))).toBe(true);
    expect(isSerializedPage({ ...serializedPage(), fragments: 'x' })).toBe(false);
    expect(isSerializedPage({ ...serializedPage(), fragments: [1] })).toBe(false);
  });
});

describe('kitFromPage assets and sheets', () => {
  const jar = (files: Record<string, { type: string; body: string }>) => ({
    fetch: async (address: string) => {
      const found = files[address];
      return found ? new Response(found.body, { headers: { 'content-type': found.type } }) : new Response('', { status: 404 });
    },
  }) as unknown as Session;

  it('names a file of unknown type by its address\'s extension when known and .bin otherwise, and keeps one asset for the same bytes', async () => {
    const octet = 'application/octet-stream';
    const kit = await kitFromPage(jar({
      'https://app.test/font.woff2': { type: octet, body: 'font bytes' },
      'https://app.test/copy/font.woff2': { type: octet, body: 'font bytes' },
      'https://app.test/blob.dat': { type: octet, body: 'other bytes' },
    }), serializedPage({
      styles: [{ css: '@font-face{src:url(font.woff2)}.a{background:url(copy/font.woff2)}.b{background:url(blob.dat)}', base: 'https://app.test/', conditions: [], root: 0 }],
    }));
    const names = [...kit.assets.keys()];
    expect(names).toHaveLength(2);
    expect(names.filter((name) => name.endsWith('.woff2'))).toHaveLength(1);
    expect(names.filter((name) => name.endsWith('.bin'))).toHaveLength(1);
  });

  it('leaves a shadow root\'s style out of kit.styles and keeps the page\'s own', async () => {
    const kit = await kitFromPage(jar({}), serializedPage({
      styles: [
        { css: '.page-rule{color:red}', base: 'https://app.test/', conditions: [], root: 0 },
        { css: '.shadow-rule{color:blue}', base: 'https://app.test/', conditions: [], root: 1 },
      ],
    }));
    expect(kit.styles).toContain('.page-rule');
    expect(kit.styles).not.toContain('.shadow-rule');
  });
});
