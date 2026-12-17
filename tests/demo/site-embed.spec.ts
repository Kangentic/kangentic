/**
 * Boots the built demo in a frame shaped like kangentic.com's, so a scene that fails only on the
 * site fails here first (kangentic.com #192):
 *
 *  - the site's iframe attributes: `sandbox="allow-scripts allow-same-origin allow-forms"`,
 *    `credentialless`, `referrerpolicy="no-referrer"` and `allow="focus-without-user-activation"`;
 *  - a host on another site than the frame (localhost hosting 127.0.0.1);
 *  - the frame held at opacity 0.01 while it boots and shown at 1 on its ready message;
 *  - the site's two shapes: an inline figure (`inert`, `loop=1`, 1600 by 1000) and the full size
 *    dialog (`view`, `theme=rust` and `embed=1` alone, at a 2560 screen's 2560 by 1251).
 *
 * It runs on Playwright's Chromium, which is ahead of Chrome stable, so a Chrome change that breaks
 * a scene shows up at release time whatever Chromium the desktop app ships (#1491).
 *
 * The server starts from a worker fixture, never a file-level beforeAll, so `--shard` can cut this
 * file anywhere (tests/unit/ui-shard-plan.test.ts says why for static-demo.spec.ts). The harness is
 * a small copy of static-demo.spec.ts's: importing that file would register its tests here too.
 */
import { test as base, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { startDemoServer } from '../../demo/static-server.mjs';
import { SCENES } from '../captures/scenes';

const DIST_DIR = path.resolve(__dirname, '..', '..', 'dist', 'demo');

/**
 * demo/boot.js gives itself 20s to reach the reveal; the cold module load rides on top of that.
 * static-demo.spec.ts keeps the same number, so change both together.
 */
const READY_TIMEOUT_MS = 25_000;

/** How long the held case holds each board file, standing in for a page busy booting other frames. */
const BOARD_FILE_HOLD_MS = 1500;

/** What kangentic.com allows its frames, so a scene that types can focus its field. */
const SITE_ALLOW = 'focus-without-user-activation';

/** How the site frames a scene (kangentic.com src/components/AppFigure.astro and src/pages/index.astro). */
interface SiteFrameShape {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** The inline figure is `inert`: its veil takes the pointer, and the frame takes no focus from the page. */
  readonly inert: boolean;
  /** The inline figure loops its scene (`loop=1`); the full size dialog boots it once. */
  readonly loop: boolean;
}

/** The two shapes the site embeds a scene in, each at a size it is shown at. */
const SITE_FRAME_SHAPES: readonly SiteFrameShape[] = [
  { name: 'an inline figure', width: 1600, height: 1000, inert: true, loop: true },
  { name: 'a full size dialog', width: 2560, height: 1251, inert: false, loop: false },
];

type DemoServer = Awaited<ReturnType<typeof startDemoServer>>;

let server: DemoServer;

const test = base.extend<object, { demoServer: DemoServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring.
  demoServer: [async ({}, use: (started: DemoServer) => Promise<void>) => {
    server = await startDemoServer({ distDir: DIST_DIR, port: 0 });
    await use(server);
    await server.close();
  }, { scope: 'worker', auto: true }],
});

/** A message the frame posts to its host page. */
interface DemoHostMessage { type: string; reason?: string }

interface SiteFrameOptions extends SiteFrameShape {
  /** False leaves out the `allow` attribute the site sets. */
  allowFocus?: boolean;
}

/**
 * Serve a host page shaped like the site's and open it on another site than the frame. Served, not
 * set as content: an about:blank host is not a secure context, so neither is the frame. localhost
 * is a secure context, and a different site from the server's 127.0.0.1. The icon link keeps the
 * browser from asking the server for a favicon it 404s.
 */
async function hostSiteFrame(page: Page, sceneName: string, options: SiteFrameOptions): Promise<void> {
  const frameUrl = new URL(server.url);
  frameUrl.searchParams.set('view', sceneName);
  frameUrl.searchParams.set('theme', 'rust');
  frameUrl.searchParams.set('embed', '1');
  if (options.loop) frameUrl.searchParams.set('loop', '1');
  const allow = options.allowFocus === false ? '' : ` allow="${SITE_ALLOW}"`;
  const inert = options.inert ? ' inert' : '';
  const iframe = `<iframe id="demo" title="Kangentic web demo" width="${options.width}" height="${options.height}"${inert}`
    + ` sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer" credentialless${allow}`
    + ` style="display:block;border:0;opacity:0.01" src="${frameUrl.toString()}"></iframe>`;
  // The site keeps a booting frame at 1 percent and shows it on the ready message. Opacity 0 would
  // stall it, because Chromium does not render a sandboxed board under an opacity 0 ancestor
  // (demo/README.md).
  const recorder = '<script>window.__demoMessages = []; window.addEventListener("message", (event) => {'
    + ' window.__demoMessages.push(event.data);'
    + ' if (event.data && event.data.type === "kangentic-demo-ready") document.getElementById("demo").style.opacity = "1"; });</script>';
  const hostPath = `/site-host/${test.info().testId}.html`;
  server.routes[hostPath] = {
    body: `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>body { margin: 0 }</style></head><body>${recorder}${iframe}</body></html>`,
  };
  await page.goto(`http://localhost:${server.port}${hostPath}`);
}

function readHostMessages(page: Page): Promise<DemoHostMessage[]> {
  return page.evaluate(() => (window as { __demoMessages?: DemoHostMessage[] }).__demoMessages ?? []);
}

/** The first ready or error message the frame posts, waited for up to the boot budget. */
async function bootOutcome(page: Page): Promise<DemoHostMessage> {
  let outcome: DemoHostMessage | undefined;
  await expect.poll(async () => {
    outcome = (await readHostMessages(page)).find((message) => message.type === 'kangentic-demo-ready' || message.type === 'kangentic-demo-error');
    return outcome?.type ?? 'nothing yet';
  }, { timeout: READY_TIMEOUT_MS, message: 'the frame posted neither kangentic-demo-ready nor kangentic-demo-error' }).not.toBe('nothing yet');
  if (!outcome) throw new Error('the frame posted no outcome');
  return outcome;
}

/** The error card's text inside the frame. The posted reason can be a fixed line, so the card says why. */
async function errorCardText(page: Page): Promise<string> {
  const card = page.frameLocator('#demo').getByTestId('demo-error');
  return (await card.count()) > 0 ? (await card.innerText()).trim() : '(no error card in the frame)';
}

async function expectReady(page: Page): Promise<void> {
  const outcome = await bootOutcome(page);
  if (outcome.type !== 'kangentic-demo-ready') {
    throw new Error(`the frame posted ${outcome.type}: ${await errorCardText(page)}`);
  }
  await expect(page.locator('#demo')).toHaveCSS('opacity', '1');
}

/**
 * Every scene that moves. A frame plays its choreography up to the pose before it posts ready, so
 * these boots run those steps in the site's frame. The cycle after ready posts nothing to the host,
 * so a boot here does not check it. static-demo.spec.ts plays each cycle back to rest.
 */
const CHOREOGRAPHED_SCENES = Object.values(SCENES).filter((scene) => (scene.choreography ?? []).length > 0);

test('the registry carries choreographed scenes, among them artifacts-canvas', () => {
  // Vacuity guard: the loops below would pass on an empty list.
  expect(CHOREOGRAPHED_SCENES.length).toBeGreaterThan(0);
  expect(CHOREOGRAPHED_SCENES.map((scene) => scene.name)).toContain('artifacts-canvas');
});

for (const shape of SITE_FRAME_SHAPES) {
  test.describe(`${shape.name} at ${shape.width}x${shape.height}`, () => {
    // The page is the frame's size: Chromium paints no frames for a cross-origin frame off screen,
    // and one that never paints never boots.
    test.use({ viewport: { width: shape.width, height: shape.height } });

    for (const scene of CHOREOGRAPHED_SCENES) {
      test(`view=${scene.name} posts kangentic-demo-ready`, async ({ page }) => {
        test.setTimeout(READY_TIMEOUT_MS + 20_000);
        await hostSiteFrame(page, scene.name, shape);
        await expectReady(page);
      });
    }

    test(`view=artifacts-canvas posts kangentic-demo-ready with its board files held ${BOARD_FILE_HOLD_MS / 1000}s`, async ({ page }) => {
      // On a page that boots many frames at once the viewer lays its boards out late, and a drag
      // that does not wait for that lands on the empty canvas (kangentic.com #192). Holding the
      // board files stands in for that page. Each is held from its own request.
      test.setTimeout(READY_TIMEOUT_MS + 20_000);
      let held = false;
      await page.route((url) => url.pathname.startsWith(`${server.base}a/`), async (route) => {
        held = true;
        await new Promise((resolve) => setTimeout(resolve, BOARD_FILE_HOLD_MS));
        await route.continue();
      });
      await hostSiteFrame(page, 'artifacts-canvas', shape);
      await expectReady(page);
      expect(held, 'a board file was requested under /a/, so the hold applied').toBe(true);
    });
  });
}

/** The dialog's shape: not inert, so the focus allow is the only thing between the frame and focus. */
const DIALOG_SHAPE = SITE_FRAME_SHAPES.find((shape) => !shape.inert);
if (!DIALOG_SHAPE) throw new Error('SITE_FRAME_SHAPES has no shape that is not inert, which the focus policy case needs');

test.describe(`${DIALOG_SHAPE.name} without the focus allow`, () => {
  test.use({ viewport: { width: DIALOG_SHAPE.width, height: DIALOG_SHAPE.height } });

  test('view=artifacts-canvas posts kangentic-demo-error because its note field cannot take focus', async ({ page, browser }) => {
    // Chrome 158 and later refuse script focus in a sandboxed frame unless it is allowed
    // focus-without-user-activation, so the choreography's addNote finds its field unfocused.
    test.setTimeout(READY_TIMEOUT_MS + 20_000);
    const major = Number(browser.version().split('.')[0]);
    expect(major, `Chromium ${browser.version()} predates the focus policy this case checks`).toBeGreaterThanOrEqual(158);
    await hostSiteFrame(page, 'artifacts-canvas', { ...DIALOG_SHAPE, allowFocus: false });
    const outcome = await bootOutcome(page);
    expect(
      outcome.type,
      'artifacts-canvas readied in a sandboxed frame with no focus allow. Either Chrome stopped refusing script focus there, '
      + `and kangentic.com can drop allow="${SITE_ALLOW}", or the choreography no longer needs a focused field to add a note.`,
    ).toBe('kangentic-demo-error');
    expect(await errorCardText(page)).toContain('adds a note only from a focused');
  });
});
