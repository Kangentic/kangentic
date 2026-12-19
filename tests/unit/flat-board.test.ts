/**
 * A board read as it is drawn, turned into flat files or refused. What a user loses if this goes: a
 * board that reacts, or names what only its own page can show, published as a still copy that is
 * not the board, or a flat copy that fetches files twice or loses a link's text.
 *
 * The browser half (how a flat board looks) is tests/ui/published-canvas.spec.ts.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DrawnBoard, ReadBoard } from '../../src/main/artifacts/local/drawn-boards';
import { flatBoard } from '../../src/main/artifacts/local/flat-board';

const NONCE = 'abc123';
const ROOT = 'http://127.0.0.1:4000/a/token/v1.rabc';
const BOARD_ADDRESS = `${ROOT}/boards/1.html`;

const drawn = (overrides: Partial<DrawnBoard> = {}): DrawnBoard => ({
  rootAttributes: [], bodyAttributes: [], rootFontSize: '16px', bodyBackground: null, plainWhite: true,
  styles: [], html: '<p>Board</p>', references: [], inlineStyles: [], scripts: [], needsItsPage: false,
  ...overrides,
});

interface Run {
  /** The board, or null when it keeps its own page. */
  board: Awaited<ReturnType<typeof flatBoard>>;
  /** Each file asked for, in order. */
  reads: string[];
}

async function flatten(overrides: Partial<DrawnBoard>, files: Record<string, string> = {}): Promise<Run> {
  const reads: string[] = [];
  const read: ReadBoard = { address: BOARD_ADDRESS, height: 480, board: drawn(overrides) };
  const board = await flatBoard({
    title: 'Cart',
    width: 800,
    read,
    nonce: NONCE,
    readFile: async (file) => {
      reads.push(file);
      return file in files ? Buffer.from(files[file]) : null;
    },
  });
  return { board, reads };
}

const sheet = (css: string): Partial<DrawnBoard> => ({ styles: [{ css, href: null, media: '' }] });

describe('a board that keeps its own page', () => {
  it('is one that has no read, or that the read says needs its page', async () => {
    const read: ReadBoard = { address: BOARD_ADDRESS, height: 480, board: null };
    expect(await flatBoard({ title: 'Cart', width: 800, read, nonce: NONCE, readFile: async () => null })).toBeNull();
    expect((await flatten({ needsItsPage: true })).board).toBeNull();
    expect((await flatten({})).board).not.toBeNull();
  });

  it('names a picture as a bare string in a sheet or a style, which only a full parser tells from any string', async () => {
    expect((await flatten(sheet('a{background:image-set("a.png" 1x)}'))).board).toBeNull();
    expect((await flatten(sheet('a{background:IMAGE-SET( \'a.png\' 1x)}'))).board).toBeNull();
    expect((await flatten({ inlineStyles: ['background:image-set("a.png" 1x)'] })).board).toBeNull();
    expect((await flatten({ bodyBackground: 'image-set("a.png" 1x)' })).board).toBeNull();
    // Named through url() it is an address like any other.
    expect((await flatten(sheet('a{background:image-set(url(none.png) 1x)}'))).board).not.toBeNull();
  });

  it('imports a sheet into a layer or under a support condition, which a flat sheet cannot say', async () => {
    const files = { 'boards/more.css': 'h2{color:red}' };
    expect((await flatten(sheet('@import "more.css" layer(base);'), files)).board).toBeNull();
    expect((await flatten(sheet('@import "more.css" layer;'), files)).board).toBeNull();
    expect((await flatten(sheet('@import url(more.css) supports(display:grid);'), files)).board).toBeNull();
  });

  it('imports a sheet under a media condition as that sheet inside the media rule', async () => {
    const { board } = await flatten(sheet('@import "more.css" screen and (min-width:600px);'), { 'boards/more.css': 'h2{color:red}' });
    expect(board?.css).toContain('@media screen and (min-width:600px){h2{color:red}}');
    const plain = await flatten(sheet('@import "more.css";'), { 'boards/more.css': 'h2{color:red}' });
    expect(plain.board?.css).toContain('h2{color:red}');
    expect(plain.board?.css).not.toContain('@media');
  });

  it('holds a data address of a type it cannot give a file extension, and keeps one it can', async () => {
    expect((await flatten(sheet('a{background:url(data:text/plain,hello)}'))).board).toBeNull();
    expect((await flatten({ inlineStyles: ['background:url(data:application/octet-stream;base64,AAAA)'] })).board).toBeNull();
    expect((await flatten({ references: ['data:text/html,<p>x</p>'], html: 'kngreferenceabc123n0e' })).board).toBeNull();

    const { board } = await flatten(sheet('a{background:url(data:image/png;base64,AAAA)}'));
    expect(board?.files).toHaveLength(1);
    expect(board?.files[0].path).toMatch(/^files\/[0-9a-f]{16}\.png$/);
    expect(board?.css).toContain(`url("./${board?.files[0].path}")`);
  });

  it('points an empty data address at no file instead of holding it', async () => {
    const { board } = await flatten(sheet('a{background:url(data:image/png;base64,)}'));
    expect(board?.css).toContain('url("./files/none")');
    expect(board?.files).toEqual([]);
  });

  it('has a script from a data or blob address, which the copy cannot read', async () => {
    expect((await flatten({ scripts: [{ source: 'data:text/javascript,1', text: '' }] })).board).toBeNull();
    expect((await flatten({ scripts: [{ source: ' DATA:text/javascript,1', text: '' }] })).board).toBeNull();
    expect((await flatten({ scripts: [{ source: 'blob:http://127.0.0.1:4000/id', text: '' }] })).board).toBeNull();
  });

  it('has an external script that reacts, and not one that only draws or one the view would not load', async () => {
    const reacting = { 'boards/app.js': 'button.addEventListener("click", open)' };
    expect((await flatten({ scripts: [{ source: 'app.js', text: '' }] }, reacting)).board).toBeNull();
    const drawing = { 'boards/app.js': 'document.body.append("Hello")' };
    expect((await flatten({ scripts: [{ source: 'app.js', text: '' }] }, drawing)).board).not.toBeNull();
    // Served from anywhere else, it never ran in the view, so it is not what the board is.
    const elsewhere = await flatten({ scripts: [{ source: 'http://example.invalid/app.js', text: '' }] }, reacting);
    expect(elsewhere.board).not.toBeNull();
    expect(elsewhere.reads).toEqual([]);
  });

  it('has a sheet that imports itself, which stops at the depth it is read to', async () => {
    const { board } = await flatten({ styles: [{ css: null, href: 'a.css', media: '' }] }, { 'boards/a.css': '@import "a.css"; p{color:red}' });
    // The sheet itself and eight imports of it (MAX_IMPORT_DEPTH), and nothing past them.
    expect(board?.css.match(/p\{color:red\}/g)).toHaveLength(9);
  });
});

describe('the files of a flat board', () => {
  it('reads a file the board names more than once, once', async () => {
    const files = { 'pictures/a.png': 'picture' };
    const { board, reads } = await flatten({
      references: ['../pictures/a.png', '../pictures/a.png'],
      html: '<img src="kngreferenceabc123n0e"><img src="kngreferenceabc123n1e">',
      styles: [{ css: 'a{background:url(../pictures/a.png)}', href: null, media: '' }],
      inlineStyles: ['background:url(../pictures/a.png)'],
    }, files);
    expect(reads).toEqual(['pictures/a.png']);
    expect(board?.files).toHaveLength(1);
    const name = `files/${createHash('sha256').update('picture').digest('hex').slice(0, 16)}.png`;
    expect(board?.files[0].path).toBe(name);
    expect(board?.html).toBe(`<img src="./${name}"><img src="./${name}">`);
  });

  it('points a file the version does not have, or an address anywhere else, at no file', async () => {
    const { board } = await flatten({
      references: ['../missing.png', 'http://example.invalid/a.png'],
      html: '<img src="kngreferenceabc123n0e"><img src="kngreferenceabc123n1e">',
    });
    expect(board?.html).toBe('<img src="./files/none"><img src="./files/none">');
    expect(board?.files).toEqual([]);
  });

  it('replaces each token once, so text in a replaced value that looks like a token stays as written', async () => {
    const { board } = await flatten({
      // A fragment is written as it is, and this one reads like the next token.
      references: ['#kngreferenceabc123n1e', '#second'],
      html: '<a href="kngreferenceabc123n0e">one</a><a href="kngreferenceabc123n1e">two</a>',
    });
    expect(board?.html).toBe('<a href="#kngreferenceabc123n1e">one</a><a href="#second">two</a>');
  });

  it('leaves a token that has no value, and a token of another read, as it is', async () => {
    const { board } = await flatten({
      references: ['#first'],
      html: 'kngreferenceabc123n0e kngreferenceabc123n5e kngreferenceother9n0e',
    });
    expect(board?.html).toBe('#first kngreferenceabc123n5e kngreferenceother9n0e');
  });
});

describe('flatBoard', () => {
  it('turns a read into one sheet, one piece of markup, and a file for each picture, end to end', async () => {
    const files = {
      'boards/page.css': '@charset "utf-8"; @import "more.css" print; body{margin:0} .logo{background:url(../pictures/logo.png)}',
      'boards/more.css': 'h2{letter-spacing:2px}',
      'pictures/logo.png': 'logo',
      'pictures/bg.png': 'background',
    };
    const { board } = await flatten({
      rootAttributes: [['lang', 'en'], ['style', 'color:red']],
      bodyAttributes: [['class', 'dark']],
      rootFontSize: '18px',
      bodyBackground: 'url(../pictures/bg.png) no-repeat',
      plainWhite: false,
      styles: [
        { css: null, href: 'page.css', media: 'screen' },
        { css: 'p{margin:0}', href: null, media: 'all' },
        { css: '   ', href: null, media: '' },
      ],
      html: '<img src="kngreferenceabc123n0e"><p style="kngstyleabc123n0e">Hi</p>',
      references: ['../pictures/logo.png'],
      inlineStyles: ['background:url(../pictures/bg.png)'],
    }, files);

    expect(board).not.toBeNull();
    const flat = board!;
    expect([flat.title, flat.width, flat.height]).toEqual(['Cart', 800, 480]);
    expect(flat.rootFontSize).toBe('18px');
    expect(flat.plainWhite).toBe(false);
    expect(flat.rootAttributes).toEqual([['lang', 'en'], ['style', 'color:red']]);
    expect(flat.bodyAttributes).toEqual([['class', 'dark']]);

    const nameOf = (content: string) => `files/${createHash('sha256').update(content).digest('hex').slice(0, 16)}.png`;
    expect(flat.files.map((file) => file.path).sort()).toEqual([nameOf('logo'), nameOf('background')].sort());
    // The linked sheet under its media, with its import under its own, and the blank sheet dropped.
    expect(flat.css.startsWith('@media screen{')).toBe(true);
    expect(flat.css.endsWith('}\np{margin:0}')).toBe(true);
    expect(flat.css).toContain('@media print{h2{letter-spacing:2px}}');
    expect(flat.css).toContain(`.logo{background:url("./${nameOf('logo')}")}`);
    // The import stands where it was written, ahead of the rules after it.
    expect(flat.css.indexOf('@media print')).toBeLessThan(flat.css.indexOf('body{margin:0}'));
    expect(flat.css).not.toMatch(/@import|@charset/);
    expect(flat.html).toContain(`<img src="./${nameOf('logo')}">`);
    expect(flat.html).toContain(nameOf('background'));
    expect(flat.html).not.toContain('kng');
    expect(flat.bodyBackground).toBe(`url("./${nameOf('background')}") no-repeat`);
  });

  // A picture holds a loop at its start (#1495), and a Publish must not: its board is the one that moves.
  it('keeps a loop a sheet draws, its keyframes and the rule that plays them', async () => {
    const loop = '@keyframes spin{to{transform:rotate(360deg)}} .spinner{animation:spin 1s linear infinite}';
    const { board } = await flatten({ ...sheet(loop), html: '<div class="spinner"></div>' });
    expect(board).not.toBeNull();
    expect(board?.css).toContain('@keyframes spin{to{transform:rotate(360deg)}}');
    expect(board?.css).toContain('.spinner{animation:spin 1s linear infinite}');
    expect(board?.html).toBe('<div class="spinner"></div>');
  });
});
