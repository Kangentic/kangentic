/**
 * The local artifact server (#1370): an artifact is reached only through its
 * token, its files carry the no-network sandbox policy, and a rebinding Host or
 * a path out of the folder gets nothing.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  artifactFileCsp,
  artifactPdfCsp,
  ArtifactServer,
  closeArtifactServer,
  getArtifactServer,
  runningArtifactServer,
  isAllowedHost,
  parseArtifactRequestPath,
  STREAM_THRESHOLD_BYTES,
  VIEWER_CSP,
  withBoardHeightReporter,
} from '../../src/main/artifacts/local/artifact-server';
import { boardHeightReporter } from '../../src/artifact-viewer/board-height-reporter';
import { localArtifactFs } from '../../src/main/artifacts/local/artifact-fs';
import { LocalArtifactStore } from '../../src/main/artifacts/local/local-artifact-store';
import { MAX_ARTIFACT_FILE_BYTES } from '../../src/shared/artifacts/local-artifacts';
import { isViewerPdfFile, MOUSE_BACK_BUTTON } from '../../src/shared/artifacts/artifact-viewer-protocol';

const TOKEN = 'a'.repeat(48);

/** An HTML file as the server sends it: with the height reporter added. */
function served(html: string, origin: string): string {
  return withBoardHeightReporter(Buffer.from(html), origin).toString('utf8');
}

describe('withBoardHeightReporter', () => {
  const origin = 'http://127.0.0.1:5000';

  it('adds the reporter before the last </body>, whatever its case, or at the end without one', () => {
    const reporter = boardHeightReporter(origin);
    expect(served('<body><p>a</p></BODY></html>', origin)).toBe(`<body><p>a</p>${reporter}</BODY></html>`);
    expect(served('<p>fragment</p>', origin)).toBe(`<p>fragment</p>${reporter}`);
    expect(served('<body><code>&lt;/body&gt;</code></body>', origin)).toBe(`<body><code>&lt;/body&gt;</code>${reporter}</body>`);
  });

  it('finds the </body> by its place in the text, even after a character whose lowercase is longer', () => {
    // 'İ' (U+0130) lowercases to two code units, which shifted an index taken from the lowercased text.
    const reporter = boardHeightReporter(origin);
    expect(served('<body><p>İİİ</p></BODY></html>', origin)).toBe(`<body><p>İİİ</p>${reporter}</BODY></html>`);
  });

  it('sends an Escape typed into a board to the canvas, so a live board can be left from inside it', () => {
    const body = /^<script>([\s\S]*)<\/script>$/.exec(boardHeightReporter(origin))?.[1];
    if (!body) throw new Error('the reporter is not one script');
    const posted: { message: unknown; target: string }[] = [];
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const parent = { postMessage: (message: unknown, target: string) => posted.push({ message, target }) };
    const run = new Function('window', 'addEventListener', 'ResizeObserver', 'document', body);
    run(
      { parent },
      (type: string, listener: (event: Record<string, unknown>) => void) => listeners.set(type, listener),
      class { observe(): void { /* the height is not under test */ } },
      { documentElement: { scrollHeight: 100, getBoundingClientRect: () => ({ width: 900 }) } },
    );
    posted.length = 0;
    const keydown = listeners.get('keydown');
    if (!keydown) throw new Error('the reporter listens for no key');
    keydown({ key: 'a', isComposing: false });
    keydown({ key: 'Escape', isComposing: true });
    // Held down, it is one press.
    keydown({ key: 'Escape', isComposing: false, repeat: true });
    expect(posted).toEqual([]);
    keydown({ key: 'Escape', isComposing: false });
    expect(posted).toEqual([{ message: { kngGesture: { kind: 'escape' } }, target: origin }]);

    // The mouse's back button inside a live board goes back to the overview; other buttons do not.
    posted.length = 0;
    const mouseup = listeners.get('mouseup');
    if (!mouseup) throw new Error('the reporter listens for no mouse button');
    let prevented = 0;
    const press = (button: number) => mouseup({ button, preventDefault: () => { prevented += 1; } });
    press(0);
    press(2);
    expect(posted).toEqual([]);
    press(MOUSE_BACK_BUTTON);
    expect(posted).toEqual([{ message: { kngGesture: { kind: 'back' } }, target: origin }]);
    expect(prevented).toBe(1);
  });

  it('presses the page only for the view around the board, and only while the click is still waited for (#1538)', () => {
    const body = /^<script>([\s\S]*)<\/script>$/.exec(boardHeightReporter(origin))?.[1];
    if (!body) throw new Error('the reporter is not one script');
    const posted: unknown[] = [];
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const parent = { postMessage: (message: unknown) => posted.push(message) };
    let looked = 0;
    const run = new Function('window', 'addEventListener', 'ResizeObserver', 'document', body);
    run(
      { parent },
      (type: string, listener: (event: Record<string, unknown>) => void) => listeners.set(type, listener),
      class { observe(): void { /* the height is not under test */ } },
      { documentElement: { scrollHeight: 100, getBoundingClientRect: () => ({ width: 900 }) }, elementFromPoint: () => { looked += 1; return null; } },
    );
    posted.length = 0;
    const ask = (source: unknown, until: number) => listeners.get('message')?.({
      source, data: { kngPress: { id: 4, x: 1, y: 1, count: 1, until } }, stopImmediatePropagation: () => undefined,
    });
    ask({}, Date.now() + 60_000);
    ask(parent, Date.now() - 1);
    expect(looked).toBe(0);
    expect(posted).toEqual([]);
    ask(parent, Date.now() + 60_000);
    expect(posted).toEqual([{ kngPressed: { id: 4, found: false, field: false } }]);
  });

  describe('the height it reports', () => {
    const box = (bottom: number, height: number) => ({ getBoundingClientRect: () => ({ bottom, height }) });
    const style = { paddingBottom: '28px', borderBottomWidth: '0px', marginBottom: '0px' };

    /** Runs the reporter in a framed page whose body is `page`, and returns what it posted and watched. */
    function report(page: object, frame = { rootWidth: 900, clientHeight: 800 }): { posted: unknown[]; observed: unknown[]; fire: (type: string) => void; runTimers: () => void; pageState: { readyState: string; fonts: { status: string; ready: Promise<void> } }; layOut: (size: { rootWidth: number; clientHeight: number }) => void; layOutUnrendered: (size: { rootWidth: number; clientHeight: number }) => void } {
      const script = /^<script>([\s\S]*)<\/script>$/.exec(boardHeightReporter(origin))?.[1];
      if (!script) throw new Error('the reporter is not one script');
      const posted: unknown[] = [];
      const observed: unknown[] = [];
      // Every listener of a type runs, in the order the script added them, as a page runs them.
      const listeners = new Map<string, Array<() => void>>();
      let timers: Array<() => void> = [];
      const frameWindow = { parent: { postMessage: (message: unknown) => posted.push(message) }, scrollY: 0, innerWidth: 900, rootWidth: frame.rootWidth };
      const root = { scrollHeight: 800, clientHeight: frame.clientHeight, getBoundingClientRect: () => ({ width: frameWindow.rootWidth }) };
      const pageState = { documentElement: root, scrollingElement: root, body: page, readyState: 'interactive', fonts: { status: 'loaded', ready: new Promise<void>(() => undefined) }, getAnimations: () => [] };
      const run = new Function('window', 'addEventListener', 'ResizeObserver', 'document', 'getComputedStyle', 'requestAnimationFrame', 'setTimeout', script);
      run(
        frameWindow,
        (type: string, listener: () => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
        class { observe(target: unknown): void { observed.push(target); } },
        pageState,
        () => style,
        () => 0,
        (task: () => void) => timers.push(task),
      );
      const fire = (type: string): void => { for (const listener of listeners.get(type) ?? []) listener(); };
      const runTimers = (): void => {
        const due = timers;
        timers = [];
        for (const task of due) task();
      };
      /** Gives the page its boxes and tells it nothing, as Chromium does for a frame it does not render. */
      const layOutUnrendered = (size: { rootWidth: number; clientHeight: number }): void => {
        frameWindow.rootWidth = size.rootWidth;
        root.clientHeight = size.clientHeight;
      };
      const layOut = (size: { rootWidth: number; clientHeight: number }): void => {
        layOutUnrendered(size);
        fire('resize');
      };
      return { posted, observed, fire, runTimers, pageState, layOut, layOutUnrendered };
    }

    it('measures once for all the animations that start together, and once at the load', () => {
      // One measure reads every element. A board of 29 spinners measured 30 times at its load (#1527).
      let measures = 0;
      let bottom = 300;
      const line = { getBoundingClientRect: () => ({ bottom, height: 24 }) };
      const page = { ...box(800, 800), getElementsByTagName: () => { measures += 1; return [line]; } };
      const { posted, fire, runTimers, pageState } = report(page);
      pageState.readyState = 'complete';
      measures = 0;
      fire('load');
      expect(measures).toBe(1);

      measures = 0;
      for (let start = 0; start < 29; start += 1) fire('animationstart');
      expect(measures).toBe(0);
      // What the animations moved is read after the last of them started.
      bottom = 340;
      runTimers();
      expect(measures).toBe(1);
      expect(posted.at(-1)).toEqual({ kngBoardHeight: 368, kngOwnChange: true });

      // A later start is measured too.
      bottom = 380;
      fire('animationstart');
      runTimers();
      expect(measures).toBe(2);
      expect(posted.at(-1)).toEqual({ kngBoardHeight: 408, kngOwnChange: true });
    });

    it('waits for the page to be laid out, so a page that loaded with no boxes yet never sets the height', () => {
      // Seen in Chromium: the window has its size and the page is complete, and its root is 0 wide.
      let bottom = 0;
      const line = { getBoundingClientRect: () => ({ bottom, height: 24 }) };
      const { posted, fire, pageState, layOut } = report({ ...box(0, 0), getElementsByTagName: () => [line] }, { rootWidth: 0, clientHeight: 300 });
      pageState.readyState = 'complete';
      fire('load');
      expect(posted).toEqual([]);
      bottom = 62;
      layOut({ rootWidth: 480, clientHeight: 300 });
      expect(posted).toEqual([{ kngBoardHeight: 90 }, { kngBoardColor: null }]);
    });

    it('looks again by itself for its boxes, so a board out of view that loaded with none still says its height', () => {
      // Chromium renders no frame for it: no observer call and no resize ever come, and timers still run.
      const line = { getBoundingClientRect: () => ({ bottom: 62, height: 24 }) };
      const { posted, fire, runTimers, pageState, layOutUnrendered } = report({ ...box(800, 800), getElementsByTagName: () => [line] }, { rootWidth: 0, clientHeight: 300 });
      pageState.readyState = 'complete';
      fire('load');
      runTimers();
      expect(posted).toEqual([]);
      layOutUnrendered({ rootWidth: 480, clientHeight: 300 });
      runTimers();
      expect(posted).toEqual([{ kngBoardHeight: 90 }, { kngBoardColor: null }]);
    });

    it('waits for a page still loading to have boxes and its web font, and reports it empty once it has loaded', () => {
      let bottom = 0;
      const line = { getBoundingClientRect: () => ({ bottom, height: bottom }) };
      const page = { getBoundingClientRect: () => ({ bottom, height: bottom }), getElementsByTagName: () => [line] };
      const { posted, fire, pageState } = report(page);
      expect(posted).toEqual([]);
      pageState.fonts.status = 'loading';
      bottom = 113;
      fire('resize');
      expect(posted).toEqual([]);
      pageState.fonts.status = 'loaded';
      bottom = 106;
      fire('resize');
      expect(posted).toEqual([{ kngBoardHeight: 134 }, { kngBoardColor: null }]);

      bottom = 0;
      const empty = report(page);
      empty.pageState.readyState = 'complete';
      empty.fire('load');
      expect(empty.posted).toEqual([{ kngBoardHeight: 0 }, { kngBoardColor: null }]);
    });

    it('says which changes the content made by itself, and which came with a new frame height', () => {
      let bottom = 372;
      const line = { getBoundingClientRect: () => ({ bottom, height: 24 }) };
      const { posted, fire, layOut } = report({ ...box(800, 800), getElementsByTagName: () => [line] }, { rootWidth: 900, clientHeight: 563 });
      // The viewer fits the frame to it, and nothing follows; then the web font loads.
      layOut({ rootWidth: 900, clientHeight: 400 });
      bottom = 332;
      fire('load');
      // A `vh` block follows the frame's next height.
      bottom = 272;
      layOut({ rootWidth: 900, clientHeight: 360 });
      expect(posted).toEqual([{ kngBoardHeight: 400 }, { kngBoardColor: null }, { kngBoardHeight: 360, kngOwnChange: true }, { kngBoardHeight: 300 }]);
    });

    it('is the bottom of the content plus the body padding, so a short drawing in a taller frame shrinks its board', () => {
      // An 800 frame holding a card that ends at 150, a badge placed below it, and an empty script.
      const page = { ...box(800, 800), getElementsByTagName: () => [box(150, 120), box(196, 20), box(0, 0)] };
      const { posted, observed } = report(page);
      expect(posted).toEqual([{ kngBoardHeight: 224 }, { kngBoardColor: null }]);
      expect(observed).toContain(page);
    });

    it('ignores a height the drawing set on its body', () => {
      // An agent's `body { height: 620px }` above a drawing that ends at 300.
      const page = { ...box(620, 620), getElementsByTagName: () => [box(300, 260)] };
      expect(report(page).posted).toEqual([{ kngBoardHeight: 328 }, { kngBoardColor: null }]);
    });

    it('is the body itself when nothing in it has a height', () => {
      const page = { ...box(400, 400), getElementsByTagName: () => [box(0, 0)] };
      expect(report(page).posted).toEqual([{ kngBoardHeight: 400 }, { kngBoardColor: null }]);
    });
  });

  it('keeps an origin that holds a closing script tag or a line separator inside its script, and still posts to it', () => {
    const separators = String.fromCharCode(0x2028, 0x2029);
    const hostile = `x</script><script>alert(1)</script>${separators}y`;
    const reporter = boardHeightReporter(hostile);
    expect(reporter.indexOf('</script>')).toBe(reporter.length - '</script>'.length);
    expect(reporter).not.toMatch(/[\u2028\u2029]/);
    // Every `<`, `>` and separator in the origin literal is a lowercase \uXXXX escape.
    const slash = String.fromCharCode(92);
    const escaped = (code: string): string => `${slash}u${code}`;
    const lessThan = escaped('003c');
    const greaterThan = escaped('003e');
    const expectedLiteral = `"x${lessThan}/script${greaterThan}${lessThan}script${greaterThan}alert(1)${lessThan}/script${greaterThan}${escaped('2028')}${escaped('2029')}y"`;
    expect(reporter).toContain(expectedLiteral);

    const body = /^<script>([\s\S]*)<\/script>$/.exec(reporter)?.[1];
    if (!body) throw new Error('the reporter is not one script');
    const targets: string[] = [];
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const parent = { postMessage: (_message: unknown, target: string) => targets.push(target) };
    const run = new Function('window', 'addEventListener', 'ResizeObserver', 'document', body);
    run(
      { parent },
      (type: string, listener: (event: Record<string, unknown>) => void) => listeners.set(type, listener),
      class { observe(): void { /* the height is not under test */ } },
      { documentElement: { scrollHeight: 100, getBoundingClientRect: () => ({ width: 900 }) } },
    );
    listeners.get('keydown')?.({ key: 'Escape', isComposing: false });
    // The height and the color on start, then the Escape gesture: all to the origin exactly as given.
    expect(targets).toEqual([hostile, hostile, hostile]);
  });

  it('posts only to the server origin and only from a framed page', () => {
    const reporter = boardHeightReporter(origin);
    const targets = [...reporter.matchAll(/postMessage\((?:\{[^}]*\}+|message),("[^"]*")\)/g)].map((match) => match[1]);
    expect(targets.length).toBe(reporter.split('postMessage(').length - 1);
    expect(new Set(targets)).toEqual(new Set([JSON.stringify(origin)]));
    expect(reporter).toContain('if(window.parent===window)return;');
  });
});

describe('parseArtifactRequestPath', () => {
  it('reads a version, the Original and the viewer', () => {
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v3/boards/pricing.html`)).toEqual({ kind: 'artifact', token: TOKEN, version: 3, file: 'boards/pricing.html' });
    expect(parseArtifactRequestPath(`/a/${TOKEN}/original/index.html`)).toEqual({ kind: 'artifact', token: TOKEN, version: 'original', file: 'index.html' });
    expect(parseArtifactRequestPath('/viewer/')).toEqual({ kind: 'viewer', file: 'index.html' });
    expect(parseArtifactRequestPath('/viewer/viewer.js?x=1')).toEqual({ kind: 'viewer', file: 'viewer.js' });
  });

  it('reads a version at a revision, so a version its build replaced has a new address', () => {
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v3.rmk2x9f0a/boards/pricing.html`)).toEqual({ kind: 'artifact', token: TOKEN, version: 3, file: 'boards/pricing.html' });
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v3.r/index.html`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v3.rABC/index.html`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/original.r1/index.html`)).toBeNull();
  });

  it('refuses a path out of the folder, a bad token and a bad version', () => {
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v1/../../secret`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v1/%2e%2e/secret`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v1/..%2Fsecret`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v1/a%5Cb`)).toBeNull();
    expect(parseArtifactRequestPath('/a/short/v1/index.html')).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v0/index.html`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/latest/index.html`)).toBeNull();
    expect(parseArtifactRequestPath(`/a/${TOKEN}/v1/`)).toBeNull();
    expect(parseArtifactRequestPath('/viewer/../index.html')).toBeNull();
    expect(parseArtifactRequestPath('/mcp/project')).toBeNull();
  });
});

describe('isAllowedHost', () => {
  it('takes loopback at the port only', () => {
    expect(isAllowedHost('127.0.0.1:5000', 5000)).toBe(true);
    expect(isAllowedHost('localhost:5000', 5000)).toBe(true);
    expect(isAllowedHost('evil.example:5000', 5000)).toBe(false);
    expect(isAllowedHost('127.0.0.1:5001', 5000)).toBe(false);
    expect(isAllowedHost(undefined, 5000)).toBe(false);
  });
});

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, urlPath: string, options: { host?: string; method?: string; range?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method: options.method ?? 'GET',
      headers: { host: options.host ?? `127.0.0.1:${port}`, ...(options.range ? { range: options.range } : {}), ...options.headers },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

describe('ArtifactServer', () => {
  let server: ArtifactServer;
  let viewerRoot: string;
  let token: string;
  let reads = 0;

  beforeAll(async () => {
    viewerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-viewer-'));
    fs.writeFileSync(path.join(viewerRoot, 'index.html'), '<!doctype html><p>viewer</p>');
    fs.writeFileSync(path.join(path.dirname(viewerRoot), `${path.basename(viewerRoot)}-outside.txt`), 'outside');
    server = await ArtifactServer.start({ viewerRoot: () => viewerRoot });
    token = server.register('project:task:artifact', async (version, file) => {
      reads += 1;
      if (version === 2 && file === 'index.html') return Buffer.from('<p>v2</p>');
      if (version === 'original' && file === 'index.html') return Buffer.from('<p>original</p>');
      if (version === 'original' && file === 'clip.mp4') return Buffer.from('0123456789');
      return null;
    });
  });

  it('answers a video seek with the span it asked for', async () => {
    const part = await request(server.port, `/a/${token}/original/clip.mp4`, { range: 'bytes=2-5' });
    expect(part.status).toBe(206);
    expect(part.body).toBe('2345');
    expect(part.headers['content-range']).toBe('bytes 2-5/10');
    expect(part.headers['accept-ranges']).toBe('bytes');
    expect(part.headers['content-type']).toBe('video/mp4');
    const whole = await request(server.port, `/a/${token}/original/clip.mp4`);
    expect(whole.status).toBe(200);
    expect(whole.body).toBe('0123456789');
    const past = await request(server.port, `/a/${token}/original/clip.mp4`, { range: 'bytes=10-' });
    expect(past.status).toBe(416);
    expect(past.headers['content-range']).toBe('bytes */10');
  });

  afterAll(() => {
    server.close();
    fs.rmSync(viewerRoot, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(path.join(path.dirname(viewerRoot), `${path.basename(viewerRoot)}-outside.txt`), { force: true });
  });

  it('serves a version with the sandbox policy, and keeps the same token for the same artifact', async () => {
    const answer = await request(server.port, `/a/${token}/v2/index.html`);
    expect(answer.status).toBe(200);
    expect(answer.body).toBe(served('<p>v2</p>', server.origin));
    expect(answer.headers['content-type']).toBe('text/html; charset=utf-8');
    const origin = `http://127.0.0.1:${server.port}`;
    const policy = answer.headers['content-security-policy'];
    expect(policy).toBe(artifactFileCsp(origin));
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain('sandbox allow-scripts');
    // A sandboxed board has an opaque origin: the server is named, never 'self', so files beside it load.
    expect(policy).toContain(`default-src ${origin} `);
    expect(policy).toContain(`frame-ancestors ${origin}`);
    expect(policy).not.toContain("'self'");
    // No CORP on artifact files: it would block a board's own images and scripts.
    expect(answer.headers['cross-origin-resource-policy']).toBeUndefined();
    expect(answer.headers['cache-control']).toContain('immutable');
    expect(answer.headers['x-content-type-options']).toBe('nosniff');
    // The opaque origin and no other: a web font or a module script beside a board loads only with it.
    expect(answer.headers['access-control-allow-origin']).toBe('null');
    expect(server.register('project:task:artifact', async () => null)).toBe(token);
  });

  it('answers a second read from its cache, and the Original by its folder', async () => {
    server.register('project:task:artifact', async (version, file) => {
      reads += 1;
      if (version === 2 && file === 'index.html') return Buffer.from('<p>v2</p>');
      if (version === 'original' && file === 'index.html') return Buffer.from('<p>original</p>');
      return null;
    });
    await request(server.port, `/a/${token}/v2/index.html`);
    const before = reads;
    const again = await request(server.port, `/a/${token}/v2/index.html`);
    expect(again.body).toBe(served('<p>v2</p>', server.origin));
    expect(reads).toBe(before);
    const original = await request(server.port, `/a/${token}/original/index.html`);
    expect(original.body).toBe(served('<p>original</p>', server.origin));
    expect(original.headers['cache-control']).toBe('no-cache');
  });

  it('gives nothing for an unknown token, a missing file, a rebinding Host or a write', async () => {
    expect((await request(server.port, `/a/${'b'.repeat(48)}/v2/index.html`)).status).toBe(404);
    expect((await request(server.port, `/a/${token}/v9/index.html`)).status).toBe(404);
    expect((await request(server.port, `/a/${token}/v2/index.html`, { host: 'attacker.example' })).status).toBe(403);
    expect((await request(server.port, `/a/${token}/v2/index.html`, { method: 'POST' })).status).toBe(405);
  });

  it('serves the viewer under its own policy and nothing beside its folder', async () => {
    const viewer = await request(server.port, '/viewer/index.html');
    expect(viewer.status).toBe(200);
    expect(viewer.headers['content-security-policy']).toContain("frame-src 'self'");
    expect(viewer.headers['content-security-policy']).not.toContain('sandbox');
    expect(viewer.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect((await request(server.port, `/viewer/..%2F${path.basename(viewerRoot)}-outside.txt`)).status).toBe(404);
  });

  describe('a version digest', () => {
    const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
    const key = 'project:task:digest';
    let files: Record<string, string>;
    let digestReads: string[];
    let digestToken: string;

    const registerFiles = (): string => server.register(
      key,
      async (_version, file) => {
        digestReads.push(file);
        return Object.hasOwn(files, file) ? Buffer.from(files[file]) : null;
      },
      null,
      async (version) => (version === 4 ? Object.keys(files).map((file) => ({ path: file, size: files[file].length, hash: null })) : null),
    );

    beforeEach(() => {
      files = { 'canvas.json': '{}', 'board.html': '<p>board</p>', 'kit/styles.css': 'p{}' };
      digestReads = [];
      server.unregister(key);
      digestToken = registerFiles();
    });

    it('is every file of the version with the hash of its bytes, for the viewer page alone', async () => {
      const answer = await request(server.port, `/d/${digestToken}/v4.rabc`);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ files: { 'canvas.json': sha256('{}'), 'board.html': sha256('<p>board</p>'), 'kit/styles.css': sha256('p{}') } });
      expect(answer.headers['content-type']).toContain('application/json');
      expect(answer.headers['cache-control']).toBe('no-store');
      // A board's opaque origin is never allowed to read which files a version holds.
      expect(answer.headers['access-control-allow-origin']).toBeUndefined();
      expect(answer.headers['cross-origin-resource-policy']).toBe('same-origin');
    });

    it('reads each file once, and the board that asks for it next takes it from the cache', async () => {
      await request(server.port, `/d/${digestToken}/v4`);
      expect([...digestReads].sort()).toEqual(['board.html', 'canvas.json', 'kit/styles.css']);
      await request(server.port, `/d/${digestToken}/v4`);
      expect((await request(server.port, `/a/${digestToken}/v4/board.html`)).body).toBe(served('<p>board</p>', server.origin));
      expect(digestReads).toHaveLength(3);
    });

    it('is read again once the version is replaced', async () => {
      const first = JSON.parse((await request(server.port, `/d/${digestToken}/v4`)).body);
      files['board.html'] = '<p>redrawn</p>';
      server.forgetVersion(key, 4);
      const second = JSON.parse((await request(server.port, `/d/${digestToken}/v4`)).body);
      expect(second.files['board.html']).toBe(sha256('<p>redrawn</p>'));
      expect(second.files['board.html']).not.toBe(first.files['board.html']);
    });

    it('gives a file it could not read no hash, and asks again the next time', async () => {
      const kept = files['board.html'];
      delete files['board.html'];
      const missing = async (): Promise<{ path: string; size: number; hash: null }[]> => [{ path: 'board.html', size: kept.length, hash: null }, { path: 'canvas.json', size: 2, hash: null }];
      server.register(key, async (_version, file) => (Object.hasOwn(files, file) ? Buffer.from(files[file]) : null), null, missing);
      expect(JSON.parse((await request(server.port, `/d/${digestToken}/v4`)).body).files['board.html']).toBeNull();
      files['board.html'] = kept;
      expect(JSON.parse((await request(server.port, `/d/${digestToken}/v4`)).body).files['board.html']).toBe(sha256(kept));
    });

    it('hashes a file too large to hold in pieces, to the hash of its whole bytes', async () => {
      // Each word holds its own offset, so a piece read twice, skipped or out of order changes the hash.
      const large = Buffer.alloc(STREAM_THRESHOLD_BYTES + 1024 * 1024 + 8);
      for (let offset = 0; offset < large.length; offset += 4) large.writeUInt32LE(offset, offset);
      const spans: { start: number; length: number }[] = [];
      let closes = 0;
      server.register(
        key,
        () => { throw new Error('a large file is never read whole'); },
        async () => ({
          size: large.length,
          modifiedMs: null,
          read: async (start: number, length: number) => {
            spans.push({ start, length });
            return large.subarray(start, start + length);
          },
          close: async () => { closes += 1; },
        }),
        async () => [{ path: 'clip.mp4', size: large.length, hash: null }],
      );
      const answer = await request(server.port, `/d/${digestToken}/v4`);
      expect(JSON.parse(answer.body).files['clip.mp4']).toBe(createHash('sha256').update(large).digest('hex'));
      expect(spans.length).toBeGreaterThan(1);
      let next = 0;
      for (const span of spans) {
        expect(span.start).toBe(next);
        expect(span.length).toBeLessThan(large.length);
        next += span.length;
      }
      expect(next).toBe(large.length);
      expect(closes).toBe(1);
    });

    it('gives a large file that ends before its size no hash, never the hash of the part it read', async () => {
      const size = STREAM_THRESHOLD_BYTES + 1;
      let reads = 0;
      let closes = 0;
      server.register(
        key,
        () => { throw new Error('a large file is never read whole'); },
        async () => ({
          size,
          modifiedMs: null,
          read: async () => {
            reads += 1;
            return reads === 1 ? Buffer.alloc(1024, 1) : Buffer.alloc(0);
          },
          close: async () => { closes += 1; },
        }),
        async () => [{ path: 'clip.mp4', size, hash: null }],
      );
      const answer = await request(server.port, `/d/${digestToken}/v4`);
      expect(JSON.parse(answer.body).files['clip.mp4']).toBeNull();
      expect(closes).toBe(1);
    });

    it('keeps neither the digest nor the bytes of a file read when its version was replaced', async () => {
      const gate = deferred();
      let listings = 0;
      let reads = 0;
      let current = 'p{color:red}';
      server.register(
        key,
        async () => {
          reads += 1;
          return reads === 1 ? gate.promise : Buffer.from(current);
        },
        null,
        async () => {
          listings += 1;
          return [{ path: 'style.css', size: current.length, hash: null }];
        },
      );
      const pending = request(server.port, `/d/${digestToken}/v4`);
      await waitUntil(() => reads === 1);
      current = 'p{color:tan}';
      server.forgetVersion(key, 4);
      gate.resolve(Buffer.from('p{color:red}'));
      await pending;

      const again = await request(server.port, `/d/${digestToken}/v4`);
      expect(listings).toBe(2);
      expect(JSON.parse(again.body).files['style.css']).toBe(sha256(current));
      expect((await request(server.port, `/a/${digestToken}/v4/style.css`)).body).toBe(current);
    });

    it('lists again when its version was replaced while the files were being listed', async () => {
      let releaseListing: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { releaseListing = resolve; });
      let listings = 0;
      server.register(
        key,
        async () => Buffer.from('p{}'),
        null,
        async () => {
          listings += 1;
          if (listings === 1) await gate;
          return [{ path: 'style.css', size: 3, hash: null }];
        },
      );
      const pending = request(server.port, `/d/${digestToken}/v4`);
      await waitUntil(() => listings === 1);
      server.forgetVersion(key, 4);
      releaseListing();
      await pending;
      await request(server.port, `/d/${digestToken}/v4`);
      expect(listings).toBe(2);
    });

    it('takes a hash the listing gives as it is, and reads only the files listed without one', async () => {
      const asked: string[] = [];
      server.register(
        key,
        async (_version, file) => {
          asked.push(`read ${file}`);
          return Buffer.from('p{}');
        },
        async (_version, file) => {
          asked.push(`open ${file}`);
          return null;
        },
        async () => [
          { path: 'canvas.json', size: 2, hash: 'a'.repeat(64) },
          { path: 'clip.mp4', size: STREAM_THRESHOLD_BYTES + 1, hash: 'b'.repeat(64) },
          { path: 'style.css', size: 3, hash: null },
        ],
      );
      const answer = await request(server.port, `/d/${digestToken}/v4`);
      expect(JSON.parse(answer.body)).toEqual({ files: { 'canvas.json': 'a'.repeat(64), 'clip.mp4': 'b'.repeat(64), 'style.css': sha256('p{}') } });
      expect(asked).toEqual(['read style.css']);
    });

    it('has none for a version that is gone, the Original, or an artifact that lists no files', async () => {
      expect((await request(server.port, `/d/${digestToken}/v9`)).status).toBe(404);
      expect((await request(server.port, `/d/${digestToken}/original`)).status).toBe(404);
      expect((await request(server.port, `/d/${digestToken}/v4/board.html`)).status).toBe(404);
      expect((await request(server.port, `/d/${token}/v2`)).status).toBe(404);
    });
  });

  it('drops a token once its artifact is deleted', async () => {
    const key = 'project:task:gone';
    const goneToken = server.register(key, async () => Buffer.from('x'));
    expect((await request(server.port, `/a/${goneToken}/v1/index.html`)).status).toBe(200);
    server.unregister(key);
    expect((await request(server.port, `/a/${goneToken}/v1/index.html`)).status).toBe(404);
  });
});

describe('getArtifactServer and closeArtifactServer', () => {
  it('closes the server that finishes starting after a close, owns none, and starts a fresh one next time', async () => {
    const closeSpy = vi.spyOn(ArtifactServer.prototype, 'close');
    try {
      const pending = getArtifactServer();
      const rejection = pending.then(() => 'started', (error: Error) => error.message);
      closeArtifactServer();
      expect(await rejection).toContain('closed while it started');
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(runningArtifactServer()).toBeNull();

      const fresh = await getArtifactServer();
      expect(runningArtifactServer()).toBe(fresh);
      expect((await request(fresh.port, '/viewer/')).status).toBe(404);
    } finally {
      closeArtifactServer();
      closeSpy.mockRestore();
    }
    expect(runningArtifactServer()).toBeNull();
  });
});

describe('artifactFileCsp', () => {
  it('sandboxes scripts and never lets a page open a window', () => {
    const policy = artifactFileCsp('http://127.0.0.1:1234');
    expect(policy).toContain('sandbox allow-scripts');
    expect(policy).not.toContain('allow-popups');
  });
});

interface Deferred { promise: Promise<Buffer | null>; resolve: (bytes: Buffer | null) => void }

function deferred(): Deferred {
  let resolve: (bytes: Buffer | null) => void = () => undefined;
  const promise = new Promise<Buffer | null>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('artifactPdfCsp and isViewerPdfFile', () => {
  const origin = 'http://127.0.0.1:1234';

  it('frames a PDF with no sandbox directive, since a sandbox blocks the PDF viewer plugin, and never lets it connect out', () => {
    const policy = artifactPdfCsp(origin);
    expect(policy).not.toContain('sandbox');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain(`frame-ancestors ${origin}`);
    expect(policy).not.toBe(artifactFileCsp(origin));
  });

  it('picks only one PDF file in the folder, by name', () => {
    expect(isViewerPdfFile('report.pdf')).toBe(true);
    expect(isViewerPdfFile('REPORT.PDF')).toBe(true);
    for (const refused of ['report.html', 'report.pdf.html', '../report.pdf', 'a/report.pdf', 'a\\report.pdf', '..', '', `${'a'.repeat(200)}.pdf`, 42, null, undefined]) {
      expect(isViewerPdfFile(refused)).toBe(false);
    }
  });
});

describe('ArtifactServer.stream when the client has already gone', () => {
  it('ends without reading the file, and closes it, when the response is destroyed as streaming starts', async () => {
    const server = await ArtifactServer.start({ viewerRoot: () => null });
    try {
      const response = Object.assign(new EventEmitter(), {
        destroyed: true,
        headersSent: false,
        statusCode: 0,
        setHeader: vi.fn(),
        write: vi.fn(() => {
          // A write to a destroyed socket never drains, only closes.
          queueMicrotask(() => response.emit('close'));
          return false;
        }),
        end: vi.fn(),
        destroy: vi.fn(),
      });
      const handle = { size: 100_000, modifiedMs: null, read: vi.fn(async () => Buffer.alloc(10)), close: vi.fn(async () => undefined) };
      const stream = (server as unknown as {
        stream(request: unknown, response: unknown, handle: unknown, headers: unknown): Promise<void>;
      }).stream.bind(server);
      await stream(
        { headers: {}, method: 'GET' },
        response,
        handle,
        { contentType: 'video/mp4', csp: 'default-src none', cacheControl: 'no-cache', entityTag: null },
      );
      expect(handle.read).not.toHaveBeenCalled();
      expect(response.write).not.toHaveBeenCalled();
      expect(response.end).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalledTimes(1);
      expect(response.listenerCount('close')).toBe(0);
    } finally {
      server.close();
    }
  });
});

describe('ArtifactServer policies by file', () => {
  it('serves a PDF Original under the PDF policy and every other file under the sandbox policy', async () => {
    const server = await ArtifactServer.start({ viewerRoot: () => null });
    try {
      const token = server.register('p:t:pdf', async (_version, file) => Buffer.from(file === 'doc.pdf' ? '%PDF-1.4' : '<p>page</p>'));
      const pdf = await request(server.port, `/a/${token}/original/doc.pdf`);
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.headers['content-security-policy']).toBe(artifactPdfCsp(server.origin));
      expect(pdf.headers['content-security-policy']).not.toContain('sandbox');
      const page = await request(server.port, `/a/${token}/original/index.html`);
      expect(page.headers['content-security-policy']).toBe(artifactFileCsp(server.origin));
      expect(page.headers['content-security-policy']).toContain('sandbox allow-scripts');
    } finally {
      server.close();
    }
  });
});

describe('ArtifactServer caching and the viewer', () => {
  let server: ArtifactServer;
  let scratch: string;
  let viewerFolder: string | null;
  let calls: Array<{ version: number | 'original'; file: string }>;
  let gate: Deferred | null;

  beforeAll(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-cache-'));
    fs.writeFileSync(path.join(scratch, 'index.html'), '<!doctype html><p>viewer page</p>');
    viewerFolder = scratch;
    server = await ArtifactServer.start({ viewerRoot: () => viewerFolder });
  });

  afterAll(() => {
    server.close();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  function registerReader(key: string): string {
    return server.register(key, async (version, file) => {
      calls.push({ version, file });
      if (gate) return gate.promise;
      return Buffer.from(`${String(version)}:${file}`);
    });
  }

  function reset(): void {
    calls = [];
    gate = null;
  }

  it('caches a version but never the Original, and says so in Cache-Control', async () => {
    reset();
    const token = registerReader('p:t:cache');
    const first = await request(server.port, `/a/${token}/v1/index.html`);
    const second = await request(server.port, `/a/${token}/v1/index.html`);
    expect(first.body).toBe(served('1:index.html', server.origin));
    expect(second.body).toBe(served('1:index.html', server.origin));
    expect(calls).toHaveLength(1);
    expect(second.headers['cache-control']).toBe('private, max-age=31536000, immutable');

    const original = await request(server.port, `/a/${token}/original/index.html`);
    await request(server.port, `/a/${token}/original/index.html`);
    expect(calls.filter((call) => call.version === 'original')).toHaveLength(2);
    expect(original.headers['cache-control']).toBe('no-cache');
  });

  it('reads a version again after forgetVersion', async () => {
    reset();
    const token = registerReader('p:t:forget');
    await request(server.port, `/a/${token}/v3/index.html`);
    await request(server.port, `/a/${token}/v3/index.html`);
    expect(calls).toHaveLength(1);
    server.forgetVersion('p:t:forget', 3);
    await request(server.port, `/a/${token}/v3/index.html`);
    expect(calls).toHaveLength(2);
  });

  it('does not cache a read that was in flight when its version was forgotten', async () => {
    reset();
    const token = registerReader('p:t:inflight-forget');
    gate = deferred();
    const pending = request(server.port, `/a/${token}/v1/index.html`);
    await waitUntil(() => calls.length === 1);
    server.forgetVersion('p:t:inflight-forget', 1);
    gate.resolve(Buffer.from('stale bytes'));
    await pending;
    gate = null;
    const again = await request(server.port, `/a/${token}/v1/index.html`);
    expect(calls).toHaveLength(2);
    expect(again.body).toBe(served('1:index.html', server.origin));
  });

  it('does not cache a read that was in flight when its artifact was unregistered', async () => {
    reset();
    const token = registerReader('p:t:inflight-unregister');
    gate = deferred();
    const pending = request(server.port, `/a/${token}/v1/index.html`);
    await waitUntil(() => calls.length === 1);
    server.unregister('p:t:inflight-unregister');
    gate.resolve(Buffer.from('stale bytes'));
    await pending;
    gate = null;
    expect((await request(server.port, `/a/${token}/v1/index.html`)).status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it('adds the height reporter to HTML only, and keeps the cached bytes as saved', async () => {
    reset();
    const token = registerReader('p:t:reporter');
    const style = await request(server.port, `/a/${token}/v1/boards/style.css`);
    expect(style.body).toBe('1:boards/style.css');
    const board = await request(server.port, `/a/${token}/v1/boards/a.html`);
    const again = await request(server.port, `/a/${token}/v1/boards/a.html`);
    expect(board.body).toBe(served('1:boards/a.html', server.origin));
    // The second answer comes from the cache and still carries one reporter, not two.
    expect(again.body).toBe(board.body);
    expect(calls.filter((call) => call.file === 'boards/a.html')).toHaveLength(1);
  });

  it('answers HEAD with headers and no body, a wrong Host with 403 and a POST with 405 and Allow', async () => {
    reset();
    const token = registerReader('p:t:methods');
    const head = await request(server.port, `/a/${token}/v1/index.html`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body).toBe('');
    expect(head.headers['content-length']).toBe(String(Buffer.byteLength(served('1:index.html', server.origin))));
    expect(head.headers['content-security-policy']).toBe(artifactFileCsp(server.origin));

    const wrongHost = await request(server.port, `/a/${token}/v1/index.html`, { host: 'evil.example' });
    expect(wrongHost.status).toBe(403);

    const post = await request(server.port, `/a/${token}/v1/index.html`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe('GET, HEAD');
  });

  it('serves the viewer page under its own policy with no-store, and 404s an escape or a missing build', async () => {
    const page = await request(server.port, '/viewer/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('viewer page');
    expect(page.headers['content-security-policy']).toBe(VIEWER_CSP);
    expect(page.headers['cache-control']).toBe('no-store');

    expect((await request(server.port, '/viewer/..%2Fescape.txt')).status).toBe(404);

    viewerFolder = null;
    try {
      expect((await request(server.port, '/viewer/')).status).toBe(404);
    } finally {
      viewerFolder = scratch;
    }
  });
});

describe('ArtifactServer, a large file copied in and sent in spans', () => {
  const TASK = 'e6c16486-2e84-4348-85f6-a36480245a20';
  /** Past the size read whole, so it goes through the handle. Digits, so the body reads as text. */
  const LARGE = STREAM_THRESHOLD_BYTES + 1234;
  let server: ArtifactServer;
  let projectPath: string;
  let sourceFolder: string;
  let token: string;
  const opened: string[] = [];

  beforeAll(async () => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-stream-'));
    sourceFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-artifact-source-'));
    const digits = Buffer.alloc(LARGE);
    for (let index = 0; index < LARGE; index += 1) digits[index] = 48 + (index % 10);
    const video = path.join(sourceFolder, 'clip.mp4');
    const log = path.join(sourceFolder, 'run.log');
    fs.writeFileSync(video, digits);
    fs.writeFileSync(log, digits);
    const hugePage = path.join(sourceFolder, 'huge.html');
    fs.writeFileSync(hugePage, '');
    fs.truncateSync(hugePage, MAX_ARTIFACT_FILE_BYTES + 1);
    const store = new LocalArtifactStore(localArtifactFs(projectPath));
    const artifact = await store.saveOriginal({
      taskId: TASK,
      name: 'Clip',
      kind: 'video',
      files: [
        { path: 'clip.mp4', copyFrom: { place: 'local', path: video, size: LARGE } },
        { path: 'run.log', copyFrom: { place: 'local', path: log, size: LARGE } },
        { path: 'huge.html', copyFrom: { place: 'local', path: hugePage, size: MAX_ARTIFACT_FILE_BYTES + 1 } },
        { path: 'index.html', bytes: Buffer.from('<p>page</p>') },
      ],
    });
    server = await ArtifactServer.start({ viewerRoot: () => null });
    token = server.register(
      `p:${TASK}:${artifact.id}`,
      () => { throw new Error('a file with an opener is never read whole through the reader'); },
      (version, file) => {
        opened.push(file);
        return store.openFile(TASK, artifact.id, version, file);
      },
    );
  });

  afterAll(() => {
    server.close();
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(sourceFolder, { recursive: true, force: true, maxRetries: 3 });
  });

  it('copies a file past every byte limit in whole, and sends a seek the span it asked for', async () => {
    const seek = await request(server.port, `/a/${token}/original/clip.mp4`, { range: `bytes=${LARGE - 12}-` });
    expect(seek.status).toBe(206);
    expect(seek.headers['content-range']).toBe(`bytes ${LARGE - 12}-${LARGE - 1}/${LARGE}`);
    const lastTwelve = Array.from({ length: 12 }, (_unused, index) => String((LARGE - 12 + index) % 10)).join('');
    expect(seek.body).toBe(lastTwelve);
    const middle = await request(server.port, `/a/${token}/original/clip.mp4`, { range: 'bytes=1000005-1000009' });
    expect(middle.body).toBe('56789');
    const past = await request(server.port, `/a/${token}/original/clip.mp4`, { range: `bytes=${LARGE}-` });
    expect(past.status).toBe(416);
  });

  it('streams a large file of any type whole, with its length, and answers a HEAD with no body', async () => {
    const whole = await request(server.port, `/a/${token}/original/run.log`);
    expect(whole.status).toBe(200);
    expect(whole.headers['accept-ranges']).toBe('bytes');
    expect(whole.headers['content-length']).toBe(String(LARGE));
    expect(whole.body.length).toBe(LARGE);
    expect(whole.body.slice(0, 12)).toBe('012345678901');
    const head = await request(server.port, `/a/${token}/original/run.log`, { method: 'HEAD' });
    expect(head.headers['content-length']).toBe(String(LARGE));
    expect(head.body).toBe('');
  });

  it('tags the Original by its size and time, and answers an unchanged one with 304', async () => {
    const first = await request(server.port, `/a/${token}/original/clip.mp4`, { range: 'bytes=0-1' });
    const tag = first.headers.etag;
    expect(typeof tag).toBe('string');
    expect(first.headers['cache-control']).toBe('no-cache');
    const again = await request(server.port, `/a/${token}/original/clip.mp4`, { headers: { 'if-none-match': String(tag) } });
    expect(again.status).toBe(304);
    expect(again.body).toBe('');
    // A range taken against another copy of the file is answered whole.
    const stale = await request(server.port, `/a/${token}/original/clip.mp4`, { range: 'bytes=0-1', headers: { 'if-range': '"0-0"' } });
    expect(stale.status).toBe(200);
  });

  it('still reads a page whole, through its handle, to add the height reporter', async () => {
    const page = await request(server.port, `/a/${token}/original/index.html`);
    expect(page.status).toBe(200);
    expect(page.body).toBe(served('<p>page</p>', server.origin));
    expect(opened).toContain('index.html');
    expect((await request(server.port, `/a/${token}/original/missing.mp4`)).status).toBe(404);
  });

  it('streams a page past a file limit as saved, with no reporter, so main never holds it whole', async () => {
    const head = await request(server.port, `/a/${token}/original/huge.html`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe(String(MAX_ARTIFACT_FILE_BYTES + 1));
    const tail = await request(server.port, `/a/${token}/original/huge.html`, { range: 'bytes=-4' });
    expect(tail.status).toBe(206);
    expect(tail.body).toBe('\0\0\0\0');
  });
});
