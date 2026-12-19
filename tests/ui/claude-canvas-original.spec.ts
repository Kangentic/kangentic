/**
 * The scripts that copy a link's page, run in a real browser: which frame draws which board,
 * whether a board has drawn, and where a frame sat are answers only a laid-out page gives.
 * The page is built the way claude.ai builds a Design canvas, each board in a sandboxed frame
 * inside a content frame of another origin. The waits and the files are unit tested in
 * tests/unit/claude-canvas-original.test.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Frame, type Page } from '@playwright/test';
import type { Session, WebContents, WebFrameMain } from 'electron';
import { claudeArtifactFrame } from '../../src/main/artifacts/local/claude-artifact-frame';
import { originalFromClaudeCanvas } from '../../src/main/artifacts/local/claude-canvas-original';
import { checkClaudeShell } from '../../src/main/artifacts/local/claude-shell-check';
import type { ArtifactFileInput } from '../../src/main/artifacts/local/local-artifact-store';
import { HARNESS_STYLE_ATTRIBUTE } from '../../src/shared/artifacts/harness-marker';
import { SERIALIZE_PAGE_SCRIPT, isSerializedPage, kitFromPage, savedFrame, serializeKitScript } from '../../src/main/artifacts/local/page-serializer';

const SITE = 'https://canvas.test/';
const CONTENT = 'https://content.test/app/';

const BOARD_LIST = {
  title: 'Checkout flow',
  pages: [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
  order: ['Main.dc.html', 'Second Page.dc.html'],
  boards: {
    'Main.dc.html': { x: 0, y: 0, w: 900, h: 400, title: 'Pay' },
    'Second Page.dc.html': { x: 0, y: 0, w: 600, h: 300, title: 'Receipt', page: 'second' },
  },
};

/** Rules of claude.ai's editor, as a real board carries them. Every board has them, and they apply only where the editor is on. */
const EDITOR_RULES = `
  body[data-dc-editor-on]:not([data-dc-editor-tool="interact"]) * { cursor: default !important; user-select: none !important; }
  body[data-dc-editor-on]:not([data-dc-editor-tool="interact"]) :not([data-dc-editor-overlay-root]):not([data-dc-editor-overlay-root] *) { pointer-events: auto !important; transition: none !important; animation: none !important; }
  html:not([data-dc-canvas]) body[data-dc-editor-on] .sc-host:not(.sc-host .sc-host) { min-height: calc(100vh - var(--dc-editor-host-vpad,0px)); }
  html:not([data-dc-canvas]) body[data-dc-editor-on]:not([data-dc-capturing]) .sc-host:not(.sc-host .sc-host) { background: var(--dc-editor-host-bg,#fff); }`;

/**
 * claude.ai's editor turned on in a drawn board, its heading being edited. Its overlay comes before
 * the board and holds a picture, so a copy that drops it too early gives the board the wrong one.
 */
const TURN_EDITOR_ON = `
  document.documentElement.style.cssText = '--dc-editor-host-vpad: 0px; touch-action: none; --dc-chrome-unit: 5.4px; --dc-board-own: 7px;';
  document.documentElement.setAttribute('data-dc-editor-theme', '');
  document.body.setAttribute('data-dc-editor-on', '');
  const heading = root.querySelector('h1');
  heading.setAttribute('data-dc-editor-editing', ''); heading.setAttribute('data-dc-editor-selected', ''); heading.setAttribute('contenteditable', 'true');
  heading.setAttribute('data-dc-drag-follower', '');
  const note = root.querySelector('p');
  note.setAttribute('data-dc-dragging', ''); note.setAttribute('data-dc-tpl', 'card');
  const overlay = document.createElement('div');
  overlay.setAttribute('data-dc-editor-overlay-root', '');
  overlay.innerHTML = '<img src="${CONTENT}handle.png">Resize handle';
  root.before(overlay);
  // After the board, so the first .sc-host on the page is still the board's own.
  const dragProxy = document.createElement('div');
  dragProxy.setAttribute('data-dc-editor-drag-proxy', '');
  dragProxy.textContent = 'Drag proxy';
  root.after(dragProxy);
  const holdsBoard = document.createElement('div');
  holdsBoard.setAttribute('data-dc-editor-overlay', '');
  holdsBoard.innerHTML = '<div class="sc-host"><span>Kept board text</span></div>';
  root.after(holdsBoard);`;

/** A board's own page: its source sits in `x-dc` until its runtime draws it. */
function boardSource(text: string, afterDraw = ''): string {
  return `<!doctype html><style>html,body{height:100%;margin:0}@keyframes pulse{to{opacity:.5}}h1{color:rgb(1,2,3);animation:pulse 9s infinite}${EDITOR_RULES}</style><x-dc hidden>source</x-dc>
    <script>setTimeout(() => {
      const root = document.createElement('div');
      root.id = 'dc-root';
      root.innerHTML = '<div class="sc-host"><h1>${text}</h1><img src="${CONTENT}picture.png"><p contenteditable="true">Note</p></div>';
      document.querySelector('x-dc').replaceWith(root);
      ${afterDraw}
    }, 200);</script>`;
}

const CONTENT_PAGE = `<!doctype html><header>Canvas toolbar</header><main></main><script>
  const sources = ${JSON.stringify({ 'Main.dc.html': boardSource('Pay now', TURN_EDITOR_ON), 'Second Page.dc.html': boardSource('Receipt sent') }).replace(/<\/script/g, '<\\/script')};
  const show = (file, width, height, title) => {
    // What the live board held when the copy was done with it.
    window.leftBoard = document.querySelector('iframe')?.contentDocument.documentElement.outerHTML;
    const place = document.createElement('div');
    place.setAttribute('data-mega-artboard', file);
    place.style.cssText = 'position:relative;width:' + width + 'px;height:' + height + 'px';
    const holder = document.createElement('div');
    holder.setAttribute('data-mega-title', title);
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    frame.srcdoc = sources[file];
    holder.append(frame); place.append(holder);
    document.querySelector('main').replaceChildren(place);
  };
  show('Main.dc.html', 900, 400, 'Pay');
  addEventListener('message', (event) => { if (event.data === '#artboard-second-page') show('Second Page.dc.html', 600, 300, 'Receipt'); });
</script>`;

const SITE_PAGE = `<!doctype html><iframe name="content" src="${CONTENT}" width="1200" height="700"></iframe><script>
  addEventListener('hashchange', () => document.querySelector('iframe').contentWindow.postMessage(location.hash, '*'));
</script>`;

/** The parts of Electron's frame the copy uses, over Playwright's. */
function electronFrame(frame: Frame): WebFrameMain {
  return {
    get url() { return frame.url(); },
    get frames() { return frame.childFrames().map(electronFrame); },
    get framesInSubtree() { return frame.childFrames().map(electronFrame); },
    executeJavaScript: (script: string) => frame.evaluate(script),
  } as unknown as WebFrameMain;
}

const session = {
  fetch: async (address: string) => new Response(Buffer.from(path.posix.basename(address, '.png')), { headers: { 'content-type': 'image/png' } }),
} as unknown as Session;

async function serve(page: Page, pages: Record<string, string>): Promise<void> {
  await page.route('**/*', (route) => {
    const url = route.request().url().split('#')[0];
    if (url === `${CONTENT}project/canvas.json`) return route.fulfill({ json: BOARD_LIST });
    return pages[url] === undefined ? route.fulfill({ status: 404, body: '' }) : route.fulfill({ contentType: 'text/html', body: pages[url] });
  });
}

function textOf(files: readonly ArtifactFileInput[], path: string): string {
  const file = files.find((entry) => entry.path === path);
  return file && 'bytes' in file ? file.bytes.toString('utf8') : '';
}

test.describe.configure({ mode: 'parallel' });

test('a Design canvas is copied board by board, one on another page of it included', async ({ page }) => {
  test.setTimeout(30_000);
  await serve(page, { [SITE]: SITE_PAGE, [CONTENT]: CONTENT_PAGE });
  await page.goto(SITE);
  const content = page.frame({ name: 'content' });
  if (!content) throw new Error('The content frame did not come up');
  await content.waitForSelector('iframe');

  const guest = { mainFrame: electronFrame(page.mainFrame()), session, isDestroyed: () => page.isClosed() } as unknown as WebContents;
  const reported: string[] = [];
  const original = await originalFromClaudeCanvas(guest, electronFrame(content), (assumption) => { reported.push(assumption); });

  expect(reported).toEqual([]);
  expect(original?.title).toBe('Checkout flow');
  const files = original?.files ?? [];
  expect(JSON.parse(textOf(files, 'canvas.json'))).toEqual({
    boards: [{ file: 'index.html', title: 'Pay', width: 900 }, { file: 'board-02.html', title: 'Receipt', width: 600 }],
  });
  expect(textOf(files, 'index.html')).toContain('<h1>Pay now</h1>');
  expect(textOf(files, 'board-02.html')).toContain('<h1>Receipt sent</h1>');
  expect(textOf(files, 'index.html')).not.toContain('Canvas toolbar');
  expect(textOf(files, 'index.html')).toContain(`data:image/png;base64,${Buffer.from('picture').toString('base64')}`);

  await test.step('the live board keeps its editor: it is the owner\'s canvas, and it saves itself', async () => {
    const live = await content.evaluate(() => (window as unknown as { leftBoard: string }).leftBoard);
    for (const kept of ['<body data-dc-editor-on="">', 'Resize handle', 'data-dc-editor-editing=""', '--dc-chrome-unit', 'Drag proxy', 'data-dc-drag-follower', 'data-dc-editor-theme']) expect(live).toContain(kept);
  });

  await test.step('a saved board keeps its styles and the height claude.ai gave it', async () => {
    await page.setContent(textOf(files, 'index.html'));
    const drawn = await page.evaluate(() => {
      const heading = document.querySelector('h1');
      return { color: heading ? getComputedStyle(heading).color : '', height: document.documentElement.offsetHeight };
    });
    expect(drawn).toEqual({ color: 'rgb(1, 2, 3)', height: 400 });
  });

  await test.step('a board claude.ai\'s editor was on in is drawn as the others are, no taller than its content', async () => {
    const drawnBoard = async (file: string) => {
      // The size the viewer starts a 900px board at: 16 by 10.
      await page.setViewportSize({ width: 900, height: 562 });
      await page.setContent(textOf(files, file));
      return page.evaluate(() => {
        const bottomOf = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().bottom ?? -1;
        const heading = getComputedStyle(document.querySelector('h1') as Element);
        return {
          emptyBelowContent: bottomOf('.sc-host') - bottomOf('p') > 40,
          background: getComputedStyle(document.querySelector('.sc-host') as Element).backgroundColor,
          userSelect: heading.userSelect,
          animations: document.getAnimations().length,
          editable: Array.from(document.querySelectorAll('[contenteditable]'), (element) => element.tagName),
          pictures: document.images.length,
          editorAttributes: Array.from(document.querySelectorAll('*')).flatMap((element) => element.getAttributeNames()).filter((name) => /^data-dc-(editor|dragging$|drag-follower$)/.test(name)),
          editorProperties: Array.from(document.documentElement.style).filter((name) => /^--dc-(editor-|chrome-unit$)/.test(name)),
        };
      });
    };
    const reader = {
      emptyBelowContent: false, background: 'rgba(0, 0, 0, 0)', userSelect: 'auto', animations: 1, editable: ['P'], pictures: 1, editorAttributes: [], editorProperties: [],
    };
    expect(await drawnBoard('board-02.html')).toEqual(reader);
    expect(await drawnBoard('index.html')).toEqual(reader);
    // claude.ai's own style on the page is not the editor's.
    expect(await page.evaluate(() => document.documentElement.style.touchAction)).toBe('none');
    // index.html is the page drawn last. What is the board's own stays: a custom property that only
    // starts like the editor's, claude.ai's template marker, and an overlay that holds board content.
    expect(await page.evaluate(() => ({
      ownProperty: document.documentElement.style.getPropertyValue('--dc-board-own'),
      template: document.querySelector('p')?.getAttribute('data-dc-tpl'),
      keptBoardText: Array.from(document.querySelectorAll('.sc-host span'), (element) => element.textContent),
      dragProxy: document.body.textContent?.includes('Drag proxy'),
    }))).toEqual({ ownProperty: '7px', template: 'card', keptBoardText: ['Kept board text'], dragProxy: false });
  });
});

test('an HTML artifact is read from the frame that fills claude.ai\'s empty shell, and a page that only embeds one is read itself', async ({ page }) => {
  const embed = (style: string) => `<iframe style="border:0;${style}" srcdoc="<title>Inner</title><h1>Sums</h1>"></iframe>`;
  const titleReadFrom = async (body: string): Promise<string> => {
    await page.setContent(`<!doctype html><title>Shell</title><body style="margin:0">${body}</body>`);
    for (let index = 0; index < await page.locator('iframe').count(); index += 1) {
      await expect(page.frameLocator(`iframe >> nth=${index}`).locator('h1')).toBeAttached();
    }
    return (await savedFrame(session, await claudeArtifactFrame(electronFrame(page.mainFrame())))).title;
  };
  const full = 'display:block;width:100vw;height:100vh';
  expect(await titleReadFrom(embed(full))).toBe('Inner');
  expect(await titleReadFrom(`<h1>Report</h1>${embed(full)}`)).toBe('Shell');
  expect(await titleReadFrom(embed('width:300px;height:100px'))).toBe('Shell');
  // Two frames: the shell holds more than the artifact, so the shell is read.
  expect(await titleReadFrom(embed(full) + embed(full))).toBe('Shell');
  // One full frame that is not a srcdoc (a data URL, so nothing leaves the machine): not claude.ai's artifact frame.
  const dataFrame = `<iframe style="border:0;${full}" src="data:text/html,<title>Inner</title><h1>Sums</h1>"></iframe>`;
  expect(await titleReadFrom(dataFrame)).toBe('Shell');
});

test('a saved page keeps the pictures and fonts its styles draw with, and leaves the rest of what they name', async ({ page }) => {
  const png = (color: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${color}"/></svg>`);
  const font = fs.readFileSync(path.join(__dirname, '../../node_modules/@fontsource/inconsolata/files/inconsolata-latin-900-normal.woff2'));
  const files: Record<string, { type: string; body: string | Buffer }> = {
    [SITE]: {
      type: 'text/html', body: `<!doctype html><link rel="stylesheet" href="/static/site.css"><link rel="stylesheet" href="https://cdn.test/theme/cdn.css">
        <link rel="stylesheet" media="print" href="/static/print.css">
        <div class="hero">Hero</div><div class="tile">Tile</div><div class="badge">Badge</div>
        <p style="height:20px;background-image:url('static/img/inline.svg')">Inline &amp; more</p>
        <img id="picked" srcset="/static/img/wide.svg 2x"><svg width="20" height="20"><image href="/static/img/drawn.svg" width="20" height="20"/></svg>`,
    },
    [`${SITE}static/site.css`]: {
      type: 'text/css', body: `@import url("parts/tile.css") screen;
        @import url("print.css") print;
        @font-face{font-family:Sample;src:url(fonts/sample.woff2) format("woff2")}
        .hero{font:40px Sample;width:200px;background:url(img/hero.svg)} .hero:hover{background:url(img/hover.svg)}
        .hero::after{content:"url(img/hero.svg) </style>"}`,
    },
    [`${SITE}static/parts/tile.css`]: { type: 'text/css', body: '.tile{height:30px;background:url(../img/tile.svg)}' },
    [`${SITE}static/print.css`]: { type: 'text/css', body: 'div{display:none}' },
    // A sheet of another site: the page may draw with it and may not read it.
    'https://cdn.test/theme/cdn.css': { type: 'text/css', body: '/* it\'s theirs */ .badge{height:30px;background:url(badge.svg)}' },
    'https://cdn.test/theme/badge.svg': { type: 'image/svg+xml', body: png('rgb(1,0,0)') },
    [`${SITE}static/fonts/sample.woff2`]: { type: 'font/woff2', body: font },
    ...Object.fromEntries(['hero', 'hover', 'tile', 'inline', 'wide', 'drawn'].map((name) => [`${SITE}static/img/${name}.svg`, { type: 'image/svg+xml', body: png('rgb(2,0,0)') }])),
  };
  await page.route('**/*', (route) => {
    const file = files[route.request().url()];
    return file ? route.fulfill({ contentType: file.type, body: file.body }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(SITE);
  await page.evaluate(() => document.fonts.ready);
  // Only a listed picture is kept, and a background can still be on its way.
  await page.waitForFunction((addresses) => addresses.every((address) => performance.getEntriesByName(address).length > 0),
    ['hero', 'tile', 'inline'].map((name) => `${SITE}static/img/${name}.svg`));
  const widthOf =() => page.locator('.hero').evaluate((hero) => {
    const range = document.createRange();
    range.selectNodeContents(hero.firstChild ?? hero);
    return range.getBoundingClientRect().width;
  });
  const liveWidth = await widthOf();
  // Electron's Chromium leaves an imported sheet's own media empty, where Playwright's newer one fills it in.
  await page.evaluate(() => {
    const media = Object.getOwnPropertyDescriptor(StyleSheet.prototype, 'media');
    Object.defineProperty(StyleSheet.prototype, 'media', {
      get(this: CSSStyleSheet) { return this.ownerRule ? { mediaText: '' } : media?.get?.call(this); },
    });
  });

  const asked: string[] = [];
  const jar = {
    fetch: async (address: string) => {
      asked.push(address);
      const file = files[address];
      return file ? new Response(file.body as BodyInit, { headers: { 'content-type': file.type } }) : new Response('', { status: 404 });
    },
  } as unknown as Session;
  const { html } = await savedFrame(jar, electronFrame(page.mainFrame()));
  expect(asked).not.toContain(`${SITE}static/img/hover.svg`);

  // The saved page alone: anything it still asks the sites for fails.
  const stray: string[] = [];
  await page.unroute('**/*');
  await page.route('**/*', (route) => {
    if (route.request().url() === 'https://saved.test/') return route.fulfill({ contentType: 'text/html', body: html });
    stray.push(route.request().url());
    return route.abort();
  });
  await page.goto('https://saved.test/');
  await page.evaluate(() => document.fonts.ready);
  const drawn = await page.evaluate(() => {
    const backgroundOf = (selector: string) => getComputedStyle(document.querySelector(selector) as Element).backgroundImage.slice(0, 24);
    const picked = document.querySelector('#picked') as HTMLImageElement;
    return {
      backgrounds: ['.hero', '.tile', '.badge', 'p'].map(backgroundOf),
      picked: [picked.naturalWidth, picked.width],
      drawn: document.querySelector('image')?.getAttribute('href')?.slice(0, 19),
      text: document.querySelector('p')?.textContent,
      after: getComputedStyle(document.querySelector('.hero') as Element, '::after').content,
    };
  });
  expect(drawn).toEqual({
    backgrounds: Array.from({ length: 4 }, () => 'url("data:image/svg+xml;'),
    picked: [8, 4],
    drawn: 'data:image/svg+xml;',
    text: 'Inline & more',
    after: '"url(img/hero.svg) </style>"',
  });
  // The web font's own width, which no fallback face has.
  expect(Math.abs(await widthOf() - liveWidth)).toBeLessThan(0.5);
  expect(await page.evaluate(() => document.fonts.check('40px Sample'))).toBe(true);
  expect(stray.filter((address) => !address.endsWith('/favicon.ico'))).toEqual([]);
});

test('a design kit keeps the picked parts, only the attributes a sheet names, and draws as the page did from its own files (#1488)', async ({ page }) => {
  const picture = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(2,0,0)"/></svg>');
  const files: Record<string, { type: string; body: string | Buffer }> = {
    [SITE]: {
      type: 'text/html', body: `<!doctype html><link rel="stylesheet" href="/app.css">
        <ul><li class="card" data-testid="card" data-state="open" aria-selected="true"><b>Fix login</b> <i>today</i></li></ul>
        <img class="logo" src="/logo.svg">`,
    },
    [`${SITE}app.css`]: { type: 'text/css', body: '.card{height:30px;background:url(img/card.svg)}.card[data-state="open"]{color:rgb(9,8,7)}' },
    [`${SITE}img/card.svg`]: { type: 'image/svg+xml', body: picture },
    [`${SITE}logo.svg`]: { type: 'image/svg+xml', body: picture },
  };
  await page.route('**/*', (route) => {
    const file = files[route.request().url()];
    return file ? route.fulfill({ contentType: file.type, body: file.body }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(SITE);
  // The capture keeps a styled picture only once the browser lists it as loaded, and a background can still be on its way.
  await page.waitForFunction((address) => performance.getEntriesByName(address).length > 0, `${SITE}img/card.svg`);
  const read: unknown = await page.evaluate(serializeKitScript(['[data-testid=card]', '.nothing']));
  if (!isSerializedPage(read)) throw new Error('The kit script returned no page');
  const jar = {
    fetch: async (address: string) => {
      const file = files[address];
      return file ? new Response(file.body as BodyInit, { headers: { 'content-type': file.type } }) : new Response('', { status: 404 });
    },
  } as unknown as Session;
  const kit = await kitFromPage(jar, read);

  // Matched before the attributes were thinned; data-state stays because the sheet styles on it.
  expect(kit.fragments[1]).toBeNull();
  const card = kit.fragments[0] ?? '';
  expect(card).toContain('data-state="open"');
  expect(card).not.toContain('data-testid');
  expect(card).not.toContain('aria-selected');
  expect(card).not.toContain('data-kng-fragment');
  // A break inside every tag and none in the text, so the space between the two words stays one.
  expect(card.replace(/\n(\/?>)/g, '$1')).toBe('<li class="card" data-state="open"><b>Fix login</b> <i>today</i></li>');
  const [asset] = [...kit.assets.keys()];
  expect(asset).toMatch(/^[0-9a-f]{16}\.svg$/);
  // The kit's stylesheet is the page's own sheets, one after the other, as writeDesignKit files them.
  const kitStyles = kit.sheets.join('\n');
  expect(kitStyles).toContain(`url("assets/${asset}")`);
  expect(kit.page).toContain('<link rel="stylesheet" href="kit/styles.css"\n>');
  expect(kit.page).toContain(`src="kit/assets/${asset}"`);

  // The kit as a drawing folder serves it: a board drawn from its markup looks like the page.
  const kitFiles: Record<string, { type: string; body: string | Buffer }> = {
    'https://kit.test/board.html': { type: 'text/html', body: kit.page },
    'https://kit.test/kit/styles.css': { type: 'text/css', body: kitStyles },
    ...Object.fromEntries([...kit.assets].map(([name, bytes]) => [`https://kit.test/kit/assets/${name}`, { type: 'image/svg+xml', body: bytes }])),
  };
  await page.unroute('**/*');
  await page.route('**/*', (route) => {
    const file = kitFiles[route.request().url()];
    return file ? route.fulfill({ contentType: file.type, body: file.body }) : route.abort();
  });
  await page.goto('https://kit.test/board.html');
  const drawn = await page.locator('.card').evaluate((element) => ({
    color: getComputedStyle(element).color,
    background: getComputedStyle(element).backgroundImage,
    text: element.textContent,
  }));
  expect(drawn).toEqual({ color: 'rgb(9, 8, 7)', background: `url("https://kit.test/kit/assets/${asset}")`, text: 'Fix login today' });
  await expect(page.locator('.logo')).toHaveJSProperty('naturalWidth', 8);
});

/** Serves `files`, loads the first address and returns the kit read from it, the way main reads a page it picks from. */
async function kitOfServedPage(
  page: Page,
  files: Record<string, { type: string; body: string }>,
  entry: string,
  selectors: readonly string[],
): Promise<Awaited<ReturnType<typeof kitFromPage>>> {
  await page.route('**/*', (route) => {
    const file = files[route.request().url()];
    return file ? route.fulfill({ contentType: file.type, body: file.body }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(entry);
  const read: unknown = await page.evaluate(serializeKitScript(selectors));
  if (!isSerializedPage(read)) throw new Error('The kit script returned no page');
  const jar = {
    fetch: async (address: string) => {
      const file = files[address];
      return file ? new Response(file.body, { headers: { 'content-type': file.type } }) : new Response('', { status: 404 });
    },
  } as unknown as Session;
  return kitFromPage(jar, read);
}

const PICKED_PAGE = (head: string): string => `<!doctype html>${head}<ul><li class="card" data-state="open" aria-selected="true">Fix login</li></ul>`;

test('a design kit asks for at most 20 picked parts, and a selector that is not valid or matches twice does not break the rest (#1488)', async ({ page }) => {
  const kit = await kitOfServedPage(page, { [SITE]: { type: 'text/html', body: PICKED_PAGE('') } }, SITE, [
    ...Array.from({ length: 25 }, () => '.card'),
  ]);
  expect(kit.fragments).toHaveLength(20);

  await page.unroute('**/*');
  const mixed = await kitOfServedPage(page, { [SITE]: { type: 'text/html', body: PICKED_PAGE('') } }, SITE, ['[', '.card', 'li[data-state]']);
  // The invalid selector is only its own pick's null, and the capture still returned the page.
  expect(mixed.fragments[0]).toBeNull();
  expect(mixed.page).toContain('Fix login');
  // Two picks of one element both get its markup.
  expect(mixed.fragments[1]).toContain('Fix login');
  expect(mixed.fragments[2]).toContain('Fix login');
});

test('a design kit keeps every data and aria attribute while a sheet of another site cannot be read, and drops the ones no readable sheet names (#1488)', async ({ page }) => {
  const OTHER = 'https://cdn.test/';
  const sheet = { type: 'text/css', body: '.card{height:30px}' };
  // The other origin sends no CORS header, so the page cannot read its rules.
  const crossOrigin = await kitOfServedPage(page, {
    [SITE]: { type: 'text/html', body: PICKED_PAGE(`<link rel="stylesheet" href="${OTHER}site.css">`) },
    [`${OTHER}site.css`]: sheet,
  }, SITE, ['.card']);
  expect(crossOrigin.fragments[0]).toContain('data-state="open"');
  expect(crossOrigin.fragments[0]).toContain('aria-selected="true"');

  await page.unroute('**/*');
  const sameOrigin = await kitOfServedPage(page, {
    [SITE]: { type: 'text/html', body: PICKED_PAGE('<link rel="stylesheet" href="/site.css">') },
    [`${SITE}site.css`]: sheet,
  }, SITE, ['.card']);
  expect(sameOrigin.fragments[0]).not.toContain('data-state');
  expect(sameOrigin.fragments[0]).not.toContain('aria-selected');
});

test('a design kit leaves out the styles and elements a page\'s harness marks, and keeps the app\'s own (#1495)', async ({ page }) => {
  const kit = await kitOfServedPage(page, {
    [SITE]: {
      type: 'text/html',
      body: `<!doctype html>
        <style ${HARNESS_STYLE_ATTRIBUTE}>*, *::before, *::after { animation: none !important; transition: none !important; }</style>
        <style>.card { color: rgb(9, 8, 7); }</style>
        <div ${HARNESS_STYLE_ATTRIBUTE}>Harness badge</div>
        <ul><li class="card">Fix login</li></ul>`,
    },
  }, SITE, ['.card']);

  const styles = kit.sheets.join('\n');
  expect(styles).toContain('.card');
  expect(styles).toContain('rgb(9, 8, 7)');
  expect(styles).not.toContain('animation');
  expect(styles).not.toContain('transition');
  // Neither the marked element nor the attribute is in the markup an agent reads.
  expect(kit.page).toContain('Fix login');
  expect(kit.page).not.toContain(HARNESS_STYLE_ATTRIBUTE);
  expect(kit.page).not.toContain('Harness badge');
  expect(kit.fragments[0]).toContain('Fix login');
});

test('a design kit waits for a picture and a font still on their way, and keeps both as files (#1495)', async ({ page }) => {
  const picture = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(2,0,0)"/></svg>');
  const font = fs.readFileSync(path.join(__dirname, '..', '..', 'demo', 'fonts', 'symbols-noto-sans-symbols-symbols.woff2'));
  // Held well under the script's own wait, and long enough that the capture starts while both are still loading.
  const HELD_MS = 1500;
  const files: Record<string, { type: string; body: string | Buffer; delay: boolean }> = {
    [SITE]: {
      type: 'text/html', delay: false,
      // A sheet that loads at once, so the browser's list of loaded files is not empty (an empty one is read as untrustworthy and keeps every file).
      body: `<!doctype html><link rel="stylesheet" href="/quick.css"><style>@font-face{font-family:Held;src:url(/held.woff2) format("woff2")} body{font-family:Held,sans-serif}</style>
        <p>Text in the held font</p><img class="logo" src="/held.svg" width="8" height="8">`,
    },
    [`${SITE}quick.css`]: { type: 'text/css', body: 'p{margin:0}', delay: false },
    [`${SITE}held.svg`]: { type: 'image/svg+xml', body: picture, delay: true },
    [`${SITE}held.woff2`]: { type: 'font/woff2', body: font, delay: true },
  };
  await page.route('**/*', async (route) => {
    const file = files[route.request().url()];
    if (!file) return route.fulfill({ status: 404, body: '' });
    if (file.delay) await new Promise((resolve) => { setTimeout(resolve, HELD_MS); });
    return route.fulfill({ contentType: file.type, body: file.body });
  });
  // Not the load event, which waits for the picture: the capture has to do the waiting.
  await page.goto(SITE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.fonts.status === 'loading' && !document.images[0]?.complete);

  const read: unknown = await page.evaluate(serializeKitScript([]));
  if (!isSerializedPage(read)) throw new Error('The kit script returned no page');
  const jar = {
    fetch: async (address: string) => {
      const file = files[address];
      return file ? new Response(file.body as BodyInit, { headers: { 'content-type': file.type } }) : new Response('', { status: 404 });
    },
  } as unknown as Session;
  const kit = await kitFromPage(jar, read);

  const names = [...kit.assets.keys()];
  expect(names.filter((name) => name.endsWith('.woff2'))).toHaveLength(1);
  expect(names.filter((name) => name.endsWith('.svg'))).toHaveLength(1);
  const styles = kit.sheets.join('\n');
  expect(styles).toMatch(/url\("assets\/[0-9a-f]{16}\.woff2"\)/);
  expect(styles).not.toContain('data:,');
  expect(kit.page).toMatch(/src="kit\/assets\/[0-9a-f]{16}\.svg"/);
  expect(kit.page).not.toContain('data:,');
});

test('the page script lists the files the page loaded, and answers null once the browser\'s own list cannot be trusted', async ({ page }) => {
  const picture = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(2,0,0)"/></svg>');
  const files: Record<string, { type: string; body: string | Buffer }> = {
    [`${SITE}with-image`]: { type: 'text/html', body: '<!doctype html><img id="drawn" src="/picture.svg"><p>Image</p>' },
    [`${SITE}with-data-image`]: { type: 'text/html', body: `<!doctype html><img src="data:image/svg+xml;base64,${picture.toString('base64')}"><p>Data</p>` },
    [`${SITE}with-sheet`]: { type: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/theme.css"><p>Sheet</p>' },
    [`${SITE}picture.svg`]: { type: 'image/svg+xml', body: picture },
    [`${SITE}theme.css`]: { type: 'text/css', body: 'p{color:rgb(1,2,3)}' },
    [`${SITE}other.txt`]: { type: 'text/plain', body: 'other' },
  };
  await page.route('**/*', (route) => {
    const file = files[route.request().url()];
    return file ? route.fulfill({ contentType: file.type, body: file.body }) : route.fulfill({ status: 404, body: '' });
  });
  const loadedOf = async (): Promise<string[] | null> => (await page.evaluate(SERIALIZE_PAGE_SCRIPT) as { loaded: string[] | null }).loaded;
  /** The timing list emptied and then refilled by one unrelated file: short, but not empty. */
  const clearedButNotEmpty = async (): Promise<void> => {
    await page.evaluate(async () => {
      performance.clearResourceTimings();
      await fetch('/other.txt');
    });
    await page.waitForFunction(() => performance.getEntriesByType('resource').length > 0);
  };

  await test.step('a page whose list holds what it drew answers the list', async () => {
    await page.goto(`${SITE}with-image`);
    await expect.poll(loadedOf).toEqual(expect.arrayContaining([`${SITE}picture.svg`]));
    await page.goto(`${SITE}with-sheet`);
    await expect.poll(loadedOf).toEqual(expect.arrayContaining([`${SITE}theme.css`]));
  });

  await test.step('an empty list is null, though nothing the page drew is missing from it', async () => {
    await page.goto(`${SITE}with-data-image`);
    await page.evaluate(() => performance.clearResourceTimings());
    expect(await loadedOf()).toBeNull();
  });

  await test.step('a drawn http image missing from the list is null', async () => {
    await page.goto(`${SITE}with-image`);
    await expect(page.locator('#drawn')).toHaveJSProperty('naturalWidth', 8);
    await clearedButNotEmpty();
    expect(await loadedOf()).toBeNull();
  });

  await test.step('a stylesheet missing from the list is null', async () => {
    await page.goto(`${SITE}with-sheet`);
    await expect(page.locator('p')).toHaveCSS('color', 'rgb(1, 2, 3)');
    await clearedButNotEmpty();
    expect(await loadedOf()).toBeNull();
  });

  await test.step('a drawn data image is nothing the list counts, so it does not null it', async () => {
    await page.goto(`${SITE}with-data-image`);
    await expect(page.locator('img')).toHaveJSProperty('naturalWidth', 8);
    await clearedButNotEmpty();
    expect(await loadedOf()).toEqual([`${SITE}other.txt`]);
  });
});

test('a web component keeps its shadow root, so a menu it holds closed is not drawn open', async ({ page }) => {
  await serve(page, {
    [SITE]: `<!doctype html><style>site-menu:not(:defined){display:none} late-part:not(:defined){display:none}</style>
      <site-menu><a slot="item">Tools</a></site-menu><late-part>Not ready</late-part><script>
        let started = 0;
        customElements.define('site-badge', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<style>b{color:rgb(4,5,6)}</style><b>New</b><input>'; } });
        customElements.define('site-menu', class extends HTMLElement {
          constructor() {
            super(); started += 1; document.title = 'started ' + started;
            const root = this.attachShadow({ mode: 'open' });
            const sheet = new CSSStyleSheet(); sheet.replaceSync('.panel{display:none} .open{color:rgb(1,2,3)}');
            root.adoptedStyleSheets = [sheet];
            root.innerHTML = '<button class="open">Menu</button><img src="/picture.png"><site-badge></site-badge><div class="panel"><slot name="item"></slot></div>';
            root.querySelector('site-badge').shadowRoot.querySelector('input').value = 'typed';
          }
        });
      </script>`,
  });
  await page.goto(SITE);
  const { html } = await savedFrame(session, electronFrame(page.mainFrame()));
  expect(await page.title()).toBe('started 1');

  await page.unroute('**/*');
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto('https://saved.test/');
  await expect(page.getByText('Menu')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await expect(page.getByText('New')).toHaveCSS('color', 'rgb(4, 5, 6)');
  await expect(page.locator('input')).toHaveValue('typed');
  await expect(page.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(page.getByText('Tools')).toBeHidden();
  await expect(page.getByText('Not ready')).toBeHidden();
});

test('a page\'s embedded frames are labeled where a person saw them, and dropped where they did not', async ({ page }) => {
  await serve(page, {
    [SITE]: `<!doctype html><body style="margin:0"><h1>Report</h1>
      <iframe id="video" src="https://videos.test/clip" style="width:420px;height:200px;border:0;display:block"></iframe>
      <iframe src="https://tracker.test/pixel" width="1" height="1"></iframe>
      <iframe src="https://hidden.test/" style="display:none"></iframe>
      <iframe src="https://offscreen.test/" style="position:absolute;left:-9999px"></iframe>
      <iframe srcdoc="<p>inline</p>" width="300" height="100"></iframe>
      <p>After</p></body>`,
  });
  await page.goto(SITE);
  const before = await page.locator('#video').boundingBox();
  const { html, title } = await savedFrame(session, electronFrame(page.mainFrame()));
  expect(title).toBe('');
  expect(html).not.toContain('<iframe');

  await page.setContent(html);
  const boxes = page.locator('[data-kangentic-left-out]');
  await expect(boxes).toHaveText(['Embedded content was not copied (videos.test)', 'Embedded content was not copied']);
  const after = await boxes.first().boundingBox();
  for (const side of ['x', 'y', 'width', 'height'] as const) expect(Math.abs((after?.[side] ?? -100) - (before?.[side] ?? 0))).toBeLessThanOrEqual(2);
  await expect(page.locator('h1')).toHaveText('Report');
});

test('an object holding fallback content does not shift the canvases and fields after it, and its box names its host', async ({ page }) => {
  // Offline: the object's address is answered by serve() with a 404, so nothing leaves the machine.
  await serve(page, {
    [SITE]: `<!doctype html><body style="margin:0">
      <object data="https://objects.test/clip.pdf" style="display:block;width:300px;height:150px">
        <canvas id="inside" width="20" height="20"></canvas><input id="inside-field">
      </object>
      <canvas id="later" width="30" height="30"></canvas><input id="later-field"></body>`,
  });
  await page.goto(SITE);
  const live = await page.evaluate(() => {
    const paint = (id: string, color: string): string => {
      const canvas = document.getElementById(id) as HTMLCanvasElement;
      const context = canvas.getContext('2d');
      if (context) { context.fillStyle = color; context.fillRect(0, 0, canvas.width, canvas.height); }
      return canvas.toDataURL();
    };
    const inside = paint('inside', 'rgb(255,0,0)');
    const later = paint('later', 'rgb(0,0,255)');
    (document.getElementById('inside-field') as HTMLInputElement).value = 'inside value';
    (document.getElementById('later-field') as HTMLInputElement).value = 'later value';
    return { inside, later };
  });
  expect(live.inside).not.toBe(live.later);

  const { html } = await savedFrame(session, electronFrame(page.mainFrame()));
  expect(html).not.toContain('<object');
  expect(html).not.toContain(live.inside);
  await page.setContent(html);
  await expect(page.locator('[data-kangentic-left-out]')).toHaveText('Embedded content was not copied (objects.test)');
  await expect(page.locator('img')).toHaveCount(1);
  expect(await page.locator('img').getAttribute('src')).toBe(live.later);
  await expect(page.locator('input')).toHaveCount(1);
  await expect(page.locator('input')).toHaveValue('later value');
});

test('a frameset page is copied as a body of one labeled box per visible frame', async ({ page }) => {
  await serve(page, {
    [SITE]: `<!doctype html><frameset cols="0,50%,*">
      <frame src="https://hidden.test/"><frame src="https://left.test/"><frame src="https://right.test/"></frameset>`,
  });
  await page.goto(SITE);
  const { html } = await savedFrame(session, electronFrame(page.mainFrame()));
  expect(html).not.toContain('<frameset');
  expect(html).not.toContain('<frame ');

  await page.setContent(html);
  await expect(page.locator('frameset')).toHaveCount(0);
  await expect(page.locator('body > [data-kangentic-left-out]')).toHaveText([
    'Embedded content was not copied (left.test)',
    'Embedded content was not copied (right.test)',
  ]);
});

test('claude.ai\'s shell is told from a new one by the frame it holds, and a React artifact drawn in it is neither', async ({ page }) => {
  const full = 'display:block;border:0;width:100vw;height:100vh';
  const artifact = (style: string) => `<iframe style="${style}" srcdoc="<h1>Sums</h1>"></iframe>`;
  // A data URL, so nothing leaves the machine.
  const addressed = `<iframe style="${full}" src="data:text/html,<h1>Sums</h1>"></iframe>`;
  const holdsAnother = async (body: string, title = 'Claude User Content'): Promise<boolean> => {
    await page.setContent(`<!doctype html><title>${title}</title><body style="margin:0">${body}</body>`);
    const guest = { isDestroyed: () => page.isClosed() } as unknown as WebContents;
    const reported: string[] = [];
    await checkClaudeShell(guest, electronFrame(page.mainFrame()), (assumption) => { reported.push(assumption); });
    return reported.includes('shell_layout');
  };

  await test.step('a new shell is one whose frame is not the artifact\'s', async () => {
    expect(await holdsAnother(addressed)).toBe(true);
    expect(await holdsAnother(artifact(full) + artifact('display:none'))).toBe(true);
    expect(await holdsAnother(artifact('border:0;width:300px;height:100px'))).toBe(true);
  });
  await test.step('today\'s shell, a React artifact and any other page are not', async () => {
    expect(await holdsAnother(artifact(full))).toBe(false);
    expect(await holdsAnother('<div id="root"><h1>App</h1></div>')).toBe(false);
    expect(await holdsAnother(`<h1>App</h1>${addressed}`)).toBe(false);
    expect(await holdsAnother(`<svg width="40" height="40"></svg>${addressed}`)).toBe(false);
    // It may be a React artifact that has not drawn yet.
    expect(await holdsAnother('<div id="root"></div>')).toBe(false);
    expect(await holdsAnother(addressed, 'Quarterly report')).toBe(false);
  });
});
