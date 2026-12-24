/**
 * The files a Publish uploads and the calls that upload them, over a real store and a real
 * folder. How a board looks once it is flat needs a browser: tests/ui/published-canvas.spec.ts.
 *
 * What a user loses if this goes: a canvas published as a list of links again, a republish that
 * makes a second page or leaves old boards on the first, a file too large for claude.ai found out
 * after ten minutes, and calls the publish tool refuses.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalArtifact, LocalArtifactPublished } from '../../src/shared/types';

vi.mock('../../src/main/browser/browser-lane-manager', () => ({ withArtifactStillPage: vi.fn() }));

import { localArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import { LocalArtifactStore } from '../../src/main/artifacts/local/local-artifact-store';
import { buildPublish, type PublishBuildInput } from '../../src/main/artifacts/local/publish-build';
import type { DrawnBoard, ReadBoard } from '../../src/main/artifacts/local/drawn-boards';
import { CLAUDE_ARTIFACT_PUBLISHING } from '../../src/main/agent/adapters/claude/artifact-publishing';
import { boardSheet } from '../../src/main/agent/adapters/claude/design-canvas';
import type { ArtifactPublishing } from '../../src/main/agent/shared/artifact-publishing';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';
const SERVED = 'http://127.0.0.1:4000/a/token/v1.rabc';
const CANVAS_URL = 'https://claude.ai/artifact/Canvas1';

const drawn = (overrides: Partial<DrawnBoard> = {}): DrawnBoard => ({
  rootAttributes: [], bodyAttributes: [], rootFontSize: '16px', bodyBackground: null, plainWhite: true,
  styles: [], html: '<p>Board</p>', references: [], inlineStyles: [], scripts: [], needsItsPage: false,
  ...overrides,
});

let root: string;
let store: LocalArtifactStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-publish-'));
  store = new LocalArtifactStore(localArtifactFs(root));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

async function savedCanvas(titles: readonly string[] = ['Cart', 'Payment'], extra: { path: string; bytes: Buffer }[] = []): Promise<LocalArtifact> {
  const boards = titles.map((title, index) => ({ file: `boards/${index + 1}.html`, title, width: 800 }));
  const { artifact } = await store.saveVersion({
    taskId: TASK_ID,
    name: 'Checkout',
    files: [
      { path: 'canvas.json', bytes: Buffer.from(JSON.stringify({ boards })) },
      ...boards.map((board) => ({ path: board.file, bytes: Buffer.from(`<p>${board.title}</p>`) })),
      ...extra,
    ],
  });
  return artifact;
}

function build(artifact: LocalArtifact, overrides: Partial<PublishBuildInput> = {}, reads?: Partial<ReadBoard>[]) {
  return buildPublish({
    artifact,
    version: 1,
    store,
    publishing: CLAUDE_ARTIFACT_PUBLISHING,
    drawings: localArtifactFs(root, 'drawings'),
    viewerUrl: async () => () => 'http://127.0.0.1:4000/viewer/index.html',
    unfinished: null,
    read: async () => (reads ?? [{}, {}]).map((read, index) => ({ address: `${SERVED}/boards/${index + 1}.html`, height: 600, board: drawn(), ...read })),
    ...overrides,
  });
}

const publishFolder = () => path.join(root, '.kangentic', 'drawings', `${TASK_ID}-publish`);
/** The one folder in it, named after the artifact and version it holds. */
const versionFolder = () => path.join(publishFolder(), fs.readdirSync(publishFolder())[0]);
const written = (file: string) => fs.readFileSync(path.join(versionFolder(), ...file.split('/')), 'utf8');

/** The calls the message holds, as the agent would make them. */
function callsIn(lines: readonly string[]): Record<string, unknown>[] {
  return lines.map((line) => line.replace(/^\d+\. /, '')).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('a canvas', () => {
  it('becomes one canvas holding every board in order, with its title, created and then filled', async () => {
    const artifact = await savedCanvas();
    const result = await build(artifact);
    expect(result.form).toBe('canvas');
    expect(result.files).toEqual(['project/canvas.json', 'project/Main.dc.html', 'project/Board-2.dc.html']);
    const index = JSON.parse(written('project/canvas.json'));
    expect(index).toMatchObject({ v: 3, title: 'Checkout', order: ['Main.dc.html', 'Board-2.dc.html'] });
    expect(index.boards['Main.dc.html']).toMatchObject({ title: 'Cart', x: 0, y: 0, w: 800, h: 600 });
    expect(index.boards['Board-2.dc.html']).toMatchObject({ title: 'Payment', y: 720 });

    const [create, fill, ...more] = callsIn(result.calls.lines);
    expect(more).toEqual([]);
    expect(create).toMatchObject({ action: 'publish', title: 'Checkout' });
    expect(create).not.toHaveProperty('file_path');
    const folder = `.kangentic/drawings/${TASK_ID}-publish/${artifact.id}-v1`;
    expect(fill).toMatchObject({
      action: 'publish',
      root: folder,
      file_path: `${folder}/project/canvas.json`,
      files: { 'project/Main.dc.html': 'project/Main.dc.html', 'project/Board-2.dc.html': 'project/Board-2.dc.html' },
    });
    // The create's own link is an empty canvas.
    expect(result.calls.resultsToCreate).toBe(2);
  });

  // claude.ai refuses a font file beside a board, so the board drew in a fallback font there.
  it('holds a board\'s web font in the board itself, and its pictures beside it', async () => {
    const artifact = await savedCanvas(['Type'], [{ path: 'type.woff2', bytes: Buffer.from('font') }, { path: 'paper.png', bytes: Buffer.from('picture') }]);
    const css = '@font-face{font-family:Type;src:url(../type.woff2) format("woff2")}body{background:url(../paper.png)}';
    const result = await build(artifact, {}, [{ board: drawn({ styles: [{ href: null, css, media: '' }] }) }]);
    const main = written('project/Main.dc.html');
    expect(main).toContain(`src:url("data:font/woff2;base64,${Buffer.from('font').toString('base64')}") format("woff2")`);
    const beside = result.files.filter((file) => file.startsWith('project/files/'));
    expect(beside).toEqual([expect.stringMatching(/\.png$/)]);
    expect(main).toContain(`url("./${beside[0].slice('project/'.length)}")`);
  });

  it('is one page with every board on it when a board needs its own page', async () => {
    for (const board of [drawn({ needsItsPage: true }), drawn({ scripts: [{ source: null, text: 'button.addEventListener("click", open)' }] }), null]) {
      const result = await build(await savedCanvas(), {}, [{}, { board, height: 450.5 }]);
      expect(result.form).toBe('page');
      expect(result.files).toEqual(['index.html', 'boards/boards/1.html', 'boards/boards/2.html']);
      const page = written('index.html');
      expect(page.indexOf('>Cart</h2>')).toBeGreaterThan(0);
      expect(page.indexOf('>Payment</h2>')).toBeGreaterThan(page.indexOf('>Cart</h2>'));
      expect(page).toContain('<iframe src="boards/boards/2.html" title="Payment" width="800" height="451"');
      expect(page).not.toContain('<a ');
      // The board's own file, and what tells the page when it grows.
      expect(written('boards/boards/2.html')).toMatch(/^<p>Payment<\/p><script>.*kngBoardHeight.*<\/script>$/s);
      expect(written('boards/boards/2.html')).not.toContain('kngGesture');
      // Nor does it press anything for the page it is framed in.
      expect(written('boards/boards/2.html')).not.toContain('kngPress');
    }
  });

  it('is one page when a board is too tall for the canvas, or the agent has no canvas', async () => {
    const artifact = await savedCanvas();
    expect((await build(artifact, {}, [{}, { height: 8001 }])).form).toBe('page');
    const pagesOnly: ArtifactPublishing = { ...CLAUDE_ARTIFACT_PUBLISHING, canvasFiles: undefined };
    expect((await build(artifact, { publishing: pagesOnly })).form).toBe('page');
  });

  it('that did not draw is refused, with nothing for the agent to upload', async () => {
    await expect(build(await savedCanvas(), { read: async () => null })).rejects.toThrow('The boards could not be drawn. Try Publish again.');
    expect(fs.existsSync(publishFolder())).toBe(false);
  });

  it('shares its uploads out under the 16 MB one call holds, the index in each', async () => {
    const pictures = [1, 2, 3].map((number) => ({ path: `pictures/${number}.png`, bytes: Buffer.alloc(9 * 1024 * 1024, number) }));
    const artifact = await savedCanvas(['Gallery'], pictures);
    const board = drawn({
      html: pictures.map((_picture, index) => `<img src="kngreferenceNONCEn${index}e">`).join(''),
      references: pictures.map((picture) => `../${picture.path}`),
    });
    const result = await build(artifact, {
      // The read's own nonce marks its tokens, so the board is written for the one this build made.
      read: async (_url, work) => work({
        executeJavaScript: async (script: string) => (script.includes('viewerState') ? 'laid-out' : [{ address: `${SERVED}/boards/1.html`, height: 600 }]),
        mainFrame: {
          framesInSubtree: [{
            url: `${SERVED}/boards/1.html`,
            executeJavaScript: async (script: string) => {
              const nonce = /'kng' \+ kind \+ '([0-9a-f]+)n'/.exec(script)?.[1] ?? '';
              return { ...board, html: board.html.replaceAll('NONCE', nonce) };
            },
          }],
        },
      } as never),
    });
    expect(result.form).toBe('canvas');
    const uploads = callsIn(result.calls.lines).slice(1);
    expect(uploads).toHaveLength(3);
    for (const upload of uploads) {
      const sent = [upload.file_path as string, ...Object.keys(upload.files as object).map((file) => `${upload.root}/${file}`)];
      expect(sent[0]).toMatch(/\/project\/canvas\.json$/);
      const bytes = sent.reduce((total, file) => total + fs.statSync(path.join(root, ...file.split('/'))).size, 0);
      expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    }
    expect(result.calls.resultsToCreate).toBe(4);
    const main = written('project/Main.dc.html');
    for (const file of result.files.filter((entry) => entry.startsWith('project/files/'))) expect(main).toContain(`src="./${file.slice('project/'.length)}"`);
  });
});

describe('a page', () => {
  it('is its own files, uploaded as they are', async () => {
    const { artifact } = await store.saveVersion({
      taskId: TASK_ID,
      name: 'Pricing',
      files: [{ path: 'index.html', bytes: Buffer.from('<h1>Pricing</h1>') }, { path: 'img/logo.svg', bytes: Buffer.from('<svg/>') }],
    });
    const result = await build(artifact);
    expect(result.form).toBe('page');
    expect(written('img/logo.svg')).toBe('<svg/>');
    const calls = callsIn(result.calls.lines);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ title: 'Pricing', files: { 'img/logo.svg': 'img/logo.svg' } });
    expect(calls[0]).not.toHaveProperty('url');
    expect(result.calls.resultsToCreate).toBe(1);
  });

  it('with a file claude.ai does not take is refused by that file\'s name', async () => {
    const { artifact } = await store.saveVersion({
      taskId: TASK_ID,
      name: 'Demo',
      files: [{ path: 'index.html', bytes: Buffer.from('<p>') }, { path: 'demo.mp4', bytes: Buffer.alloc(24 * 1024 * 1024) }],
    });
    await expect(build(artifact)).rejects.toThrow('demo.mp4 is too large to publish. A published file holds up to 23 MB.');
  });
});

describe('publishing again', () => {
  const at = (published: Partial<LocalArtifactPublished>): { published: LocalArtifactPublished } =>
    ({ published: { url: CANVAS_URL, version: 1, publishedAt: '2026-12-14T00:00:00.000Z', ...published } });

  it('updates the canvas it made, reading it first, and takes away the boards it no longer has', async () => {
    const artifact = await savedCanvas();
    const result = await build({ ...artifact, ...at({ form: 'canvas', files: ['project/canvas.json', 'project/Main.dc.html', 'project/Board-2.dc.html', 'project/Board-3.dc.html'] }) });
    expect(result.previousUrl).toBe(CANVAS_URL);
    const calls = callsIn(result.calls.lines);
    expect(calls.map((call) => [call.action, call.url])).toEqual([['read', CANVAS_URL], ['list', CANVAS_URL], ['publish', CANVAS_URL]]);
    expect(calls[2].files).toMatchObject({ 'project/Board-3.dc.html': null, 'project/Main.dc.html': 'project/Main.dc.html' });
    expect(result.calls.lines.join('\n')).toContain('A file given as null is one the page had before');
    expect(result.calls.resultsToUpdate).toBe(1);
  });

  // A shared link keeps showing the newest publish: claude.ai cannot turn the page into a canvas.
  it('keeps a canvas that went up as one page a page, on its link, once its boards could be a canvas', async () => {
    const artifact = await savedCanvas();
    const result = await build({ ...artifact, ...at({ form: 'page', files: ['index.html', 'boards/gone.html'] }) });
    expect(result.form).toBe('page');
    expect(result.previousUrl).toBe(CANVAS_URL);
    expect(callsIn(result.calls.lines).at(-1)).toMatchObject({ url: CANVAS_URL, files: { 'boards/gone.html': null } });
  });

  // claude.ai cannot turn one into the other, and a page from before the form was recorded was a list of links.
  it('makes a new link, and never touches the old one, when a canvas now needs a page or the old one says no form', async () => {
    const artifact = await savedCanvas();
    const results = [
      await build({ ...artifact, ...at({}) }),
      await build({ ...artifact, ...at({ form: 'canvas', files: ['project/canvas.json'] }) }, {}, [{}, { board: null }]),
    ];
    expect(results.map((result) => result.form)).toEqual(['canvas', 'page']);
    for (const result of results) {
      expect(result.previousUrl).toBeNull();
      expect(result.calls.lines.join('\n')).not.toContain(CANVAS_URL);
    }
  });

  it('never touches the page an Original came from', async () => {
    const artifact = await savedCanvas();
    const original = { kind: 'claude' as const, url: CANVAS_URL, bytes: 1, savedAt: '' };
    expect((await build({ ...artifact, original })).calls.lines.join('\n')).not.toContain(CANVAS_URL);
  });

  it('fills the canvas a stopped try left empty, instead of making another', async () => {
    const artifact = await savedCanvas();
    const unfinished = { url: CANVAS_URL, form: 'canvas' as const, files: ['project/canvas.json', 'project/Board-9.dc.html'] };
    const result = await build(artifact, { unfinished });
    expect(result.previousUrl).toBe(CANVAS_URL);
    expect(callsIn(result.calls.lines).at(-1)?.files).toMatchObject({ 'project/Board-9.dc.html': null });
    // A stopped try that was making one page is filled as one page.
    expect(await build(artifact, { unfinished: { ...unfinished, form: 'page' } })).toMatchObject({ form: 'page', previousUrl: CANVAS_URL });
  });

  it('clears the last publish\'s files from the folder first', async () => {
    const artifact = await savedCanvas();
    await build(artifact);
    await build(artifact, {}, [{}, { board: null }]);
    expect(fs.readdirSync(publishFolder())).toEqual([`${artifact.id}-v1`]);
    expect(fs.readdirSync(versionFolder()).sort()).toEqual(['boards', 'index.html']);
  });
});

// What stands for the board's own page must not change a name, a value or a string.
describe('a board\'s sheet', () => {
  it('names the board\'s own root and body where it named the page\'s', () => {
    expect(boardSheet('html, body { margin: 0 } :root{--ink:#111} body.dark > main{color:red}'))
      .toBe('board-root, board-body { margin: 0 } [data-board-root]{--ink:#111} board-body.dark > main{color:red}');
    expect(boardSheet('@media (min-width:600px){body{padding:8px}}')).toBe('@media (min-width:600px){board-body{padding:8px}}');
  });

  it('changes nothing that only looks like them', () => {
    for (const css of ['.body{font:body}', '#html .card-body{}', '[data-part=body]{}', 'tbody{}', 'main{--body:html;grid-area:body}', '@keyframes body{from{top:0}}']) {
      expect(boardSheet(css)).toBe(css);
    }
  });

  it('leaves nothing claude.ai would fill in or read as the sheet\'s end', () => {
    const sheet = boardSheet('p::after{content:"{{name}} </style>"}@media print{{p{top:0}}');
    expect(sheet).not.toContain('{{');
    expect(sheet).not.toContain('</');
    expect(sheet).toContain('\\7b \\7b name');
  });
});
