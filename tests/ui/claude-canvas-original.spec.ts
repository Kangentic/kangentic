/**
 * The scripts that copy a link's page, run in a real browser: which frame draws which board,
 * whether a board has drawn, and where a frame sat are answers only a laid-out page gives.
 * The page is built the way claude.ai builds a Design canvas, each board in a sandboxed frame
 * inside a content frame of another origin. The waits and the files are unit tested in
 * tests/unit/claude-canvas-original.test.ts.
 */
import { test, expect, type Frame, type Page } from '@playwright/test';
import type { Session, WebContents, WebFrameMain } from 'electron';
import { originalFromClaudeCanvas } from '../../src/main/artifacts/local/claude-canvas-original';
import type { ArtifactFileInput } from '../../src/main/artifacts/local/local-artifact-store';
import { savedFrame } from '../../src/main/artifacts/local/page-serializer';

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

/** A board's own page: its source sits in `x-dc` until its runtime draws it. */
function boardSource(text: string): string {
  return `<!doctype html><style>html,body{height:100%;margin:0}h1{color:rgb(1,2,3)}</style><x-dc hidden>source</x-dc>
    <script>setTimeout(() => {
      const root = document.createElement('div');
      root.id = 'dc-root';
      root.innerHTML = '<div class="sc-host"><h1>${text}</h1><img src="${CONTENT}picture.png"></div>';
      document.querySelector('x-dc').replaceWith(root);
    }, 200);</script>`;
}

const CONTENT_PAGE = `<!doctype html><header>Canvas toolbar</header><main></main><script>
  const sources = ${JSON.stringify({ 'Main.dc.html': boardSource('Pay now'), 'Second Page.dc.html': boardSource('Receipt sent') }).replace(/<\/script/g, '<\\/script')};
  const show = (file, width, height, title) => {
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
    get framesInSubtree() { return frame.childFrames().map(electronFrame); },
    executeJavaScript: (script: string) => frame.evaluate(script),
  } as unknown as WebFrameMain;
}

const session = {
  fetch: async () => new Response(Buffer.from('picture'), { headers: { 'content-type': 'image/png' } }),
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
  const original = await originalFromClaudeCanvas(guest, electronFrame(content));

  expect(original?.title).toBe('Checkout flow');
  const files = original?.files ?? [];
  expect(JSON.parse(textOf(files, 'canvas.json'))).toEqual({
    boards: [{ file: 'index.html', title: 'Pay', width: 900 }, { file: 'board-02.html', title: 'Receipt', width: 600 }],
  });
  expect(textOf(files, 'index.html')).toContain('<h1>Pay now</h1>');
  expect(textOf(files, 'board-02.html')).toContain('<h1>Receipt sent</h1>');
  expect(textOf(files, 'index.html')).not.toContain('Canvas toolbar');
  expect(textOf(files, 'index.html')).toContain(`data:image/png;base64,${Buffer.from('picture').toString('base64')}`);

  await test.step('a saved board keeps its styles and the height claude.ai gave it', async () => {
    await page.setContent(textOf(files, 'index.html'));
    const drawn = await page.evaluate(() => {
      const heading = document.querySelector('h1');
      return { color: heading ? getComputedStyle(heading).color : '', height: document.documentElement.offsetHeight };
    });
    expect(drawn).toEqual({ color: 'rgb(1, 2, 3)', height: 400 });
  });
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
