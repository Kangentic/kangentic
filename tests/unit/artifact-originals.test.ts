/**
 * What a person brings into the Artifacts view as a link (#1370 [24, 36]): the
 * Figma Original named from a link, and the saved page's images fetched and
 * written inline. Both take what a web page or a pasted link hands them, so each
 * branch here is one a hostile or broken input reaches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, WebContents, WebFrameMain } from 'electron';

// The link snapshot opens an offscreen page; nothing here loads one.
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ withSnapshotPage: vi.fn(), DEFAULT_LANE_WIDTH: 1280 }));
// The canvas reader runs for real unless a test answers for it, so the page tests keep their path.
vi.mock('../../src/main/artifacts/local/claude-canvas-original', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/artifacts/local/claude-canvas-original')>();
  return { ...actual, originalFromClaudeCanvas: vi.fn(actual.originalFromClaudeCanvas) };
});
const { figmaOriginal, originalFromLink } = await import('../../src/main/artifacts/local/artifact-originals');
const { originalFromClaudeCanvas } = await import('../../src/main/artifacts/local/claude-canvas-original');
const { withSnapshotPage } = await import('../../src/main/browser/browser-lane-manager');
const { inlineImages } = await import('../../src/main/artifacts/local/page-serializer');

describe('figmaOriginal with a malformed link', () => {
  it('names the Original from a path part with a bad percent escape, without throwing', () => {
    const url = new URL('https://www.figma.com/design/abc/%ZZ-Home-Page');
    expect(url.pathname).toContain('%ZZ');
    const original = figmaOriginal(url, null);
    expect(original.kind).toBe('figma');
    expect(original.name).toContain('Home Page');
    expect(original.files.map((file) => file.path)).toEqual(['index.html', 'canvas.json']);
  });

  it('still decodes a good percent escape', () => {
    const original = figmaOriginal(new URL('https://www.figma.com/design/abc/Caf%C3%A9-menu'), null);
    expect(original.name).toBe('Caf\u00e9 menu');
  });
});

describe('originalFromLink', () => {
  function framed(url: string, answer: (script: string) => unknown, framesInSubtree: WebFrameMain[] = []): WebFrameMain {
    return { url, framesInSubtree, executeJavaScript: async (script: string) => answer(script) } as unknown as WebFrameMain;
  }

  it('saves a page that is no Design canvas as one page with one board, a claude.ai artifact included', async () => {
    vi.useFakeTimers();
    try {
      const pageScript = (text: string) => (script: string): unknown => {
        if (script.includes('cloneNode')) return { html: `<h1>${text}</h1>`, images: [], title: text, width: 1280 };
        return script.includes('project/canvas.json') ? null : [];
      };
      const content = framed('https://abc.claudeusercontent.com/', pageScript('Pricing table'));
      const main = framed('https://claude.ai/artifact/x', pageScript('The toolbar around it'), [content]);
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({ mainFrame: main, session: {}, isDestroyed: () => false } as unknown as WebContents));
      for (const [kind, name] of [['claude', 'Pricing table'], ['web', 'The toolbar around it']] as const) {
        const copying = originalFromLink({ projectId: 'p', taskId: 't', url: new URL('https://claude.ai/artifact/x'), kind });
        await vi.advanceTimersByTimeAsync(30_000);
        const original = await copying;
        expect(original.name).toBe(name);
        expect(original.files.map((file) => ('bytes' in file ? [file.path, file.bytes.toString('utf8')] : []))).toEqual([
          ['index.html', `<h1>${name}</h1>`],
          ['canvas.json', expect.stringContaining(`"title": "${name}"`)],
        ]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a claude.ai Design canvas', () => {
    const canvasFiles = [{ path: 'board-1.html', bytes: Buffer.from('<p>one</p>') }];
    const pageAnswer = (script: string): unknown => (script.includes('cloneNode') ? { html: '<h1>Page</h1>', images: [], title: 'Page', width: 1280 } : null);

    async function copy(kind: 'claude' | 'web', withContentFrame: boolean, pageTitle = '') {
      const content = framed('https://abc.claudeusercontent.com/', pageAnswer);
      const main = framed('https://claude.ai/design/x', pageAnswer, withContentFrame ? [content] : []);
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({
        mainFrame: main, session: {}, isDestroyed: () => false, getTitle: () => pageTitle,
      } as unknown as WebContents));
      const copying = originalFromLink({ projectId: 'p', taskId: 't', url: new URL('https://claude.ai/design/x'), kind });
      await vi.advanceTimersByTimeAsync(30_000);
      return copying;
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(originalFromClaudeCanvas).mockReset();
    });
    afterEach(() => { vi.useRealTimers(); });

    it.each([
      ['the canvas title', 'Brand board', 'Tab title', 'Brand board'],
      ['the page title when the canvas has none', null, 'Tab title', 'Tab title'],
      ['Original when neither has one', null, '', 'Original'],
    ])('is saved with its own files and named by %s', async (_case, canvasTitle, pageTitle, expectedName) => {
      vi.mocked(originalFromClaudeCanvas).mockResolvedValue({ title: canvasTitle, files: canvasFiles });
      const original = await copy('claude', true, pageTitle);
      expect(original).toMatchObject({ name: expectedName, kind: 'claude', url: 'https://claude.ai/design/x', files: canvasFiles });
    });

    it('is never looked for in a claude.ai page with no content frame, or in a link that is not claude.ai, which save as one page', async () => {
      for (const [kind, withContentFrame] of [['claude', false], ['web', true]] as const) {
        const original = await copy(kind, withContentFrame);
        expect(original.files.map((file) => file.path)).toEqual(['index.html', 'canvas.json']);
      }
      expect(originalFromClaudeCanvas).not.toHaveBeenCalled();
    });
  });
});

describe('inlineImages', () => {
  const MEGABYTE = 1024 * 1024;

  interface FakeResponse {
    ok: boolean;
    headers: Headers;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }

  function respond(bytes: Buffer, contentType?: string): FakeResponse {
    return {
      ok: true,
      headers: new Headers(contentType === undefined ? {} : { 'content-type': contentType }),
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer,
    };
  }

  function sessionFetching(answer: (address: string) => FakeResponse) {
    const fetch = vi.fn(async (address: string) => answer(address));
    return { session: { fetch } as unknown as Session, fetch };
  }

  const pageOf = (images: string[]) => ({
    html: `<html>${images.map((_, index) => `<img src="kng-image-${index}">`).join('')}</html>`,
    images,
    title: 'Page',
    width: 1280,
  });

  const dataUrl = (text: string, type = 'image/png') => `data:${type};base64,${Buffer.from(text).toString('base64')}`;

  it('fetches only http and https addresses', async () => {
    const { session, fetch } = sessionFetching((address) => respond(Buffer.from(address), 'image/png'));
    const html = await inlineImages(session, pageOf([
      'file:///C:/Users/dev/secret.png', 'blob:https://example.com/1', 'https://example.com/a.png', 'http://example.com/b.png', 'ftp://example.com/c.png',
    ]));
    expect(fetch.mock.calls.map((call) => call[0]).sort()).toEqual(['http://example.com/b.png', 'https://example.com/a.png']);
    expect(html).toBe(`<html><img src=""><img src=""><img src="${dataUrl('https://example.com/a.png')}"><img src="${dataUrl('http://example.com/b.png')}"><img src=""></html>`);
  });

  it('starts no further fetch once the bytes taken pass 30 MB', async () => {
    // Eight images, six asked for at once: the first answer is over the cap, so the other two never start.
    const { session, fetch } = sessionFetching((address) => respond(address.endsWith('/0.png') ? Buffer.alloc(31 * MEGABYTE) : Buffer.from('small'), 'image/png'));
    const html = await inlineImages(session, pageOf(Array.from({ length: 8 }, (_, index) => `https://example.com/${index}.png`)));
    expect(fetch).toHaveBeenCalledTimes(6);
    // The cap is spent, so no image after it is kept, asked for or not.
    expect(html).toBe(`<html>${'<img src="">'.repeat(8)}</html>`);
  });

  it('asks for at most 80 images and leaves the rest of the page blank', async () => {
    const { session, fetch } = sessionFetching(() => respond(Buffer.from('p'), 'image/png'));
    const html = await inlineImages(session, pageOf(Array.from({ length: 85 }, (_, index) => `https://example.com/${index}.png`)));
    expect(fetch).toHaveBeenCalledTimes(80);
    expect(html).not.toContain('kng-image-');
    expect(html.match(/<img src="data:image\/png;base64,/g)).toHaveLength(80);
    expect(html.match(/<img src="">/g)).toHaveLength(5);
  });

  it('writes a response type that is not a plain media type as image/png, so nothing of the header reaches the page', async () => {
    const hostile = 'image/png" onerror="alert(1)';
    const { session } = sessionFetching((address) => respond(Buffer.from('pixels'), address.includes('hostile') ? hostile : address.includes('webp') ? 'image/webp; charset=binary' : undefined));
    const html = await inlineImages(session, pageOf(['https://example.com/hostile.png', 'https://example.com/a.webp', 'https://example.com/none.png']));
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('alert');
    expect(html).toContain(`<img src="${dataUrl('pixels', 'image/png')}"><img src="${dataUrl('pixels', 'image/webp')}"><img src="${dataUrl('pixels', 'image/png')}">`);
  });

  it('puts each image at its own token in one pass, so image 1 never takes the place of image 10', async () => {
    const { session } = sessionFetching((address) => respond(Buffer.from(`bytes of ${address.split('/').pop()}`), 'image/png'));
    const html = await inlineImages(session, pageOf(Array.from({ length: 11 }, (_, index) => `https://example.com/${index}`)));
    const sources = [...html.matchAll(/<img src="([^"]*)">/g)].map((match) => match[1]);
    expect(sources).toEqual(Array.from({ length: 11 }, (_, index) => dataUrl(`bytes of ${index}`)));
  });
});
