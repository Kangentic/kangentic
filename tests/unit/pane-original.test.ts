/**
 * The page in an agent's browser as an artifact's Original (#1370 [60]):
 * the caller's own pane, read at the tier that leaves it to the user, with its
 * images inlined after the pane is let go and its width kept as the board's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ withGuest: vi.fn(), boundedEvaluate: vi.fn(), openPaneForCallerTask: vi.fn(), bodyRunning: false }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false }, ipcMain: { handle: vi.fn(), on: vi.fn() }, webContents: { fromId: () => null } }));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ DEFAULT_LANE_WIDTH: 1280, withSnapshotPage: vi.fn() }));
vi.mock('../../src/main/browser/browser-pane-driver', () => ({ withGuest: hoisted.withGuest }));
vi.mock('../../src/main/browser/cdp/bounded-evaluate', () => ({ boundedEvaluate: hoisted.boundedEvaluate }));
// The opener has its own suite (browser-pane-opener.test.ts); here only when a capture calls it.
vi.mock('../../src/main/browser/browser-pane-opener', () => ({ openPaneForCallerTask: hoisted.openPaneForCallerTask }));

const { originalFromPane, kitFromPane, CAPTURE_OPENED_PAGE_NOTE } = await import('../../src/main/artifacts/local/pane-original');
const { designAgentBrowserOwner } = await import('../../src/shared/browser/browser-owner');

const REQUEST = { projectId: 'p1', callerSessionId: 's1', browserOwner: 't1', config: {} as never };

function pane(options: { url?: string; page?: unknown; error?: string | null; fetch?: (address: string) => Promise<Response> }): void {
  const guest = {
    getURL: () => options.url ?? 'http://localhost:3000/pricing',
    session: { fetch: vi.fn(options.fetch ?? (async () => new Response('', { status: 404 }))) },
  };
  hoisted.boundedEvaluate.mockResolvedValue({ value: options.page ?? null, error: options.error ?? null });
  hoisted.withGuest.mockImplementation(async (_options: unknown, body: (webContents: unknown) => Promise<unknown>) => {
    hoisted.bodyRunning = true;
    const data = await body(guest);
    hoisted.bodyRunning = false;
    return { ok: true, data };
  });
}

function pageOf(html: string, extra: Partial<{ images: string[]; title: string; width: number }> = {}) {
  return { html, images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: 'Pricing', width: 1440, ...extra };
}

describe('originalFromPane', () => {
  beforeEach(() => vi.clearAllMocks());

  it('saves the caller\'s own page at its own width, marked as captured', async () => {
    pane({ page: pageOf('<h1>Plans</h1>', { width: 1440.4 }) });
    const result = await originalFromPane(REQUEST);
    if (!result.ok) throw new Error(result.error.detail);
    expect(result.data).toMatchObject({ name: 'Pricing', kind: 'web', url: 'http://localhost:3000/pricing', captured: true });
    const files = new Map(result.data.files.map((file) => [file.path, (file as { bytes: Buffer }).bytes.toString()]));
    expect(files.get('index.html')).toBe('<h1>Plans</h1>');
    expect(JSON.parse(files.get('canvas.json') ?? '').boards).toEqual([{ file: 'index.html', title: 'Pricing', width: 1440 }]);
    expect(hoisted.withGuest.mock.calls[0][0]).toMatchObject({ selector: { projectId: 'p1', callerSessionId: 's1', callerTaskId: 't1' }, capability: 'observe' });
  });

  it('inlines web images once the pane is let go, and never fetches a file on this computer', async () => {
    const fetched: Array<{ address: string; paneHeld: boolean }> = [];
    pane({
      page: pageOf('<img src="kng-image-0"><img src="kng-image-1">', { images: ['http://localhost:3000/logo.png', 'file:///C:/Users/dev/secret.png'] }),
      fetch: async (address) => {
        fetched.push({ address, paneHeld: hoisted.bodyRunning });
        return new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
      },
    });
    const result = await originalFromPane(REQUEST);
    if (!result.ok) throw new Error(result.error.detail);
    expect((result.data.files[0] as { bytes: Buffer }).bytes.toString()).toContain('data:image/png;base64,AQID');
    expect(fetched).toEqual([{ address: 'http://localhost:3000/logo.png', paneHeld: false }]);
  });

  it('hands the agent the driver\'s own refusal, and says what to do about a page that cannot be saved', async () => {
    hoisted.withGuest.mockResolvedValue({ ok: false, error: { kind: 'automation-disabled', detail: 'Browser automation is turned off.' } });
    expect(await originalFromPane(REQUEST)).toEqual({ ok: false, error: { kind: 'automation-disabled', detail: 'Browser automation is turned off.' } });

    pane({ url: 'about:blank', page: pageOf('') });
    expect(await originalFromPane(REQUEST)).toMatchObject({ ok: false, error: { detail: expect.stringContaining('kangentic_browser_open_pane') } });

    pane({ error: 'did not settle' });
    expect(await originalFromPane(REQUEST)).toMatchObject({ ok: false, error: { detail: expect.stringContaining('did not settle') } });

    pane({ page: pageOf('x'.repeat(26 * 1024 * 1024)) });
    expect(await originalFromPane(REQUEST)).toMatchObject({ ok: false, error: { detail: expect.stringContaining('25 MB') } });
  });
});

describe("the driver's note on a capture", () => {
  const NOTE = 'The page was reset when you let go of it.';

  beforeEach(() => vi.clearAllMocks());

  /** A read that answers with the page and the note. */
  function paneWithNote(options: Parameters<typeof pane>[0]): void {
    pane(options);
    const read = hoisted.withGuest.getMockImplementation();
    if (!read) throw new Error('pane() sets the read');
    hoisted.withGuest.mockImplementation(async (...args: unknown[]) => ({ ...(await read(...args)), note: NOTE }));
  }

  it('reaches captureNote for an Original and for a kit', async () => {
    paneWithNote({ page: pageOf('<h1>Plans</h1>') });
    expect(await originalFromPane(REQUEST)).toMatchObject({ ok: true, data: { captureNote: NOTE } });

    paneWithNote({ page: { ...pageOf('<main>Plans</main>'), fragments: [] } });
    expect(await kitFromPane(REQUEST, [])).toMatchObject({ ok: true, data: { captureNote: NOTE } });
  });

  it("follows the opened-page note when a Design agent's page was opened for the capture", async () => {
    hoisted.openPaneForCallerTask.mockResolvedValue({ ok: true, data: { opened: true } });
    paneWithNote({ url: 'http://127.0.0.1:7123/', page: pageOf('<h1>Board</h1>') });
    hoisted.withGuest.mockResolvedValueOnce({ ok: false, error: { kind: 'no-pane-open', detail: 'You have no page open.' } });

    const result = await originalFromPane({ ...REQUEST, browserOwner: designAgentBrowserOwner('t1') });

    expect(result).toMatchObject({ ok: true, data: { captureNote: `${CAPTURE_OPENED_PAGE_NOTE} ${NOTE}` } });
  });

  it('stays in the detail of a page that cannot be saved', async () => {
    paneWithNote({ url: 'about:blank', page: pageOf('') });
    for (const result of [await originalFromPane(REQUEST), await kitFromPane(REQUEST, [])]) {
      expect(result).toMatchObject({ ok: false, error: { kind: 'page-not-saved', detail: expect.stringContaining(NOTE) } });
    }
  });
});

describe('kitFromPane', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the caller\'s own page into a kit under its address', async () => {
    pane({ page: { ...pageOf('<main>Plans</main>'), fragments: [null] } });
    const result = await kitFromPane(REQUEST, ['.card']);
    if (!result.ok) throw new Error(result.error.detail);
    expect(result.data.url).toBe('http://localhost:3000/pricing');
    expect(result.data.kit.page).toContain('Plans');
    expect(result.data.kit.fragments).toEqual([null]);
    expect(hoisted.withGuest.mock.calls[0][0]).toMatchObject({ selector: { projectId: 'p1', callerSessionId: 's1', callerTaskId: 't1' }, capability: 'observe' });
  });

  it('hands the agent the driver\'s own refusal, and says what to do about a pane it cannot capture', async () => {
    hoisted.withGuest.mockResolvedValue({ ok: false, error: { kind: 'automation-disabled', detail: 'Browser automation is turned off.' } });
    expect(await kitFromPane(REQUEST, [])).toEqual({ ok: false, error: { kind: 'automation-disabled', detail: 'Browser automation is turned off.' } });

    // A kit under a `file:` or `about:` address would be named to every later agent as the app.
    pane({ url: 'about:blank', page: pageOf('') });
    expect(await kitFromPane(REQUEST, [])).toMatchObject({ ok: false, error: { detail: expect.stringContaining('kangentic_browser_open_pane') } });

    pane({ error: 'did not settle' });
    expect(await kitFromPane(REQUEST, [])).toMatchObject({ ok: false, error: { detail: expect.stringContaining('did not settle') } });

    pane({ page: { html: 'not the serializer\'s shape' } });
    expect(await kitFromPane(REQUEST, [])).toMatchObject({ ok: false, error: { detail: 'The page in your browser could not be read.' } });
  });
});

/**
 * A Design agent's browser is a hidden page that closes at every turn's end
 * (#1517), so its first capture of a turn finds none. Without the open here it
 * would be told to open one on every turn, and the served build would never be
 * captured without a call it had no reason to make.
 */
describe("a capture from a Design agent's hidden page", () => {
  const DESIGNER = designAgentBrowserOwner('t1');
  const DESIGNER_REQUEST = { ...REQUEST, callerSessionId: 'design-session', browserOwner: DESIGNER };
  const NO_PANE = { ok: false, error: { kind: 'no-pane-open', detail: 'You have no page open.' } };

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.openPaneForCallerTask.mockResolvedValue({ ok: true, data: { opened: true } });
  });

  /** No page on the first read, then the page the open loaded. */
  function pageAfterOpen(page: unknown): void {
    pane({ url: 'http://127.0.0.1:7123/', page });
    const readPage = hoisted.withGuest.getMockImplementation();
    hoisted.withGuest.mockResolvedValueOnce(NO_PANE);
    if (readPage) hoisted.withGuest.mockImplementation(readPage);
  }

  it('opens its own page with no address, for its own work, and reads it', async () => {
    pageAfterOpen({ ...pageOf('<main>Board</main>'), fragments: [] });

    const result = await kitFromPane(DESIGNER_REQUEST, []);

    if (!result.ok) throw new Error(result.error.detail);
    expect(result.data.url).toBe('http://127.0.0.1:7123/');
    expect(hoisted.openPaneForCallerTask).toHaveBeenCalledTimes(1);
    const opened = hoisted.openPaneForCallerTask.mock.calls[0][0];
    // No url, and marked as a capture: the opener picks the served build ahead of another site the last turn left.
    expect(opened).toMatchObject({ projectId: 'p1', callerSessionId: 'design-session', callerTaskId: DESIGNER, purpose: 'own-work', forCapture: true });
    expect(opened).not.toHaveProperty('url');
    expect(hoisted.withGuest).toHaveBeenCalledTimes(2);
  });

  it('does the same for an Original', async () => {
    pageAfterOpen(pageOf('<h1>Board</h1>'));

    expect(await originalFromPane(DESIGNER_REQUEST)).toMatchObject({ ok: true, data: { url: 'http://127.0.0.1:7123/' } });
    expect(hoisted.openPaneForCallerTask).toHaveBeenCalledTimes(1);
  });

  it('opens nothing when its page is already open', async () => {
    pane({ page: { ...pageOf('<main>Board</main>'), fragments: [] } });

    await kitFromPane(DESIGNER_REQUEST, []);

    expect(hoisted.openPaneForCallerTask).not.toHaveBeenCalled();
  });

  // Nobody saw a page the capture opened itself, so the agent is told to check what it holds.
  it('says on both captures that it opened the page itself', async () => {
    pageAfterOpen({ ...pageOf('<main>Board</main>'), fragments: [] });
    const kit = await kitFromPane(DESIGNER_REQUEST, []);
    pageAfterOpen(pageOf('<h1>Board</h1>'));
    const original = await originalFromPane(DESIGNER_REQUEST);

    if (!kit.ok || !original.ok) throw new Error('both captures should succeed');
    expect(kit.data.captureNote).toBe(CAPTURE_OPENED_PAGE_NOTE);
    expect(original.data.captureNote).toBe(CAPTURE_OPENED_PAGE_NOTE);
  });

  it("adds the opener's own note after its own on both captures", async () => {
    const openerNote = 'The served build is not ready, so this is the last page.';
    hoisted.openPaneForCallerTask.mockResolvedValue({ ok: true, data: { opened: true, note: openerNote } });

    pageAfterOpen({ ...pageOf('<main>Board</main>'), fragments: [] });
    const kit = await kitFromPane(DESIGNER_REQUEST, []);
    pageAfterOpen(pageOf('<h1>Board</h1>'));
    const original = await originalFromPane(DESIGNER_REQUEST);

    if (!kit.ok || !original.ok) throw new Error('both captures should succeed');
    expect(kit.data.captureNote).toBe(`${CAPTURE_OPENED_PAGE_NOTE} ${openerNote}`);
    expect(original.data.captureNote).toBe(`${CAPTURE_OPENED_PAGE_NOTE} ${openerNote}`);
  });

  it('adds no note to a capture of a page that was already open', async () => {
    pane({ page: { ...pageOf('<main>Board</main>'), fragments: [] } });
    const kit = await kitFromPane(DESIGNER_REQUEST, []);
    pane({ page: pageOf('<h1>Board</h1>') });
    const original = await originalFromPane(DESIGNER_REQUEST);

    if (!kit.ok || !original.ok) throw new Error('both captures should succeed');
    expect(kit.data.captureNote).toBeUndefined();
    expect(original.data.captureNote).toBeUndefined();
  });

  it("hands back the opener's refusal, such as no address to open, and reads no second time", async () => {
    hoisted.withGuest.mockResolvedValue(NO_PANE);
    hoisted.openPaneForCallerTask.mockResolvedValue({ ok: false, error: { kind: 'no-url', detail: 'Pass url.' } });

    expect(await kitFromPane(DESIGNER_REQUEST, [])).toEqual({ ok: false, error: { kind: 'no-url', detail: 'Pass url.' } });
    expect(hoisted.withGuest).toHaveBeenCalledTimes(1);
  });

  it("never opens the task's Browser pane for the task's own agent, whose missing pane is its own to open", async () => {
    // The converse: opening one changes what the task's Browser button shows.
    hoisted.withGuest.mockResolvedValue(NO_PANE);

    expect(await kitFromPane(REQUEST, [])).toEqual(NO_PANE);
    expect(await originalFromPane({ ...REQUEST, browserOwner: undefined })).toEqual(NO_PANE);
    expect(hoisted.openPaneForCallerTask).not.toHaveBeenCalled();
  });

  it('opens nothing for a refusal that is not a missing page', async () => {
    hoisted.withGuest.mockResolvedValue({ ok: false, error: { kind: 'automation-disabled', detail: 'Browser automation is turned off.' } });

    expect(await kitFromPane(DESIGNER_REQUEST, [])).toMatchObject({ ok: false, error: { kind: 'automation-disabled' } });
    expect(hoisted.openPaneForCallerTask).not.toHaveBeenCalled();
  });
});
