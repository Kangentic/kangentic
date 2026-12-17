/**
 * The page in an agent's Browser pane as an artifact's Original (#1370 [60]):
 * the caller's own pane, read at the tier that leaves it to the user, with its
 * images inlined after the pane is let go and its width kept as the board's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ withGuest: vi.fn(), boundedEvaluate: vi.fn(), bodyRunning: false }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false }, ipcMain: { handle: vi.fn(), on: vi.fn() }, webContents: { fromId: () => null } }));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ DEFAULT_LANE_WIDTH: 1280, withSnapshotPage: vi.fn() }));
vi.mock('../../src/main/browser/browser-pane-driver', () => ({ withGuest: hoisted.withGuest }));
vi.mock('../../src/main/browser/cdp/bounded-evaluate', () => ({ boundedEvaluate: hoisted.boundedEvaluate }));

const { originalFromPane, kitFromPane } = await import('../../src/main/artifacts/local/pane-original');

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
    expect(await kitFromPane(REQUEST, [])).toMatchObject({ ok: false, error: { detail: 'The page in the Browser pane could not be read.' } });
  });
});
