/**
 * What a person brings into the Artifacts view as a link (#1370 [24, 36]): the
 * Figma Original named from a link, and the saved page's images fetched and
 * written inline. Both take what a web page or a pasted link hands them, so each
 * branch here is one a hostile or broken input reaches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, WebContents, WebFrameMain } from 'electron';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';
import type { LinkOriginal, OriginalInput } from '../../src/main/artifacts/local/artifact-originals';

const reports = vi.hoisted(() => ({ reportHandledMessage: vi.fn((..._args: unknown[]) => true) }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledMessage: reports.reportHandledMessage, reportHandledError: vi.fn() }));

// The link snapshot opens an offscreen page; nothing here loads one.
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ withSnapshotPage: vi.fn(), DEFAULT_LANE_WIDTH: 1280 }));
// The picture thread encodes a real image's pixels (image-png.test.ts). The captures here are stand-ins with bytes of their own.
vi.mock('../../src/main/artifacts/local/image-png', () => ({ imagePng: async (image: { toPNG(): Buffer }) => image.toPNG() }));
// The canvas reader runs for real unless a test answers for it, so the page tests keep their path.
vi.mock('../../src/main/artifacts/local/claude-canvas-original', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/artifacts/local/claude-canvas-original')>();
  return { ...actual, originalFromClaudeCanvas: vi.fn(actual.originalFromClaudeCanvas) };
});
const { figmaOriginal, originalFromFigma, originalFromLink } = await import('../../src/main/artifacts/local/artifact-originals');
const { resetClaudeLayoutReports } = await import('../../src/main/artifacts/local/claude-layout-report');
const { originalFromClaudeCanvas } = await import('../../src/main/artifacts/local/claude-canvas-original');
const { withSnapshotPage } = await import('../../src/main/browser/browser-lane-manager');
const { inlineFiles } = await import('../../src/main/artifacts/local/page-serializer');

/** A copy that may only be a weak one is provisional: the next good copy takes its place. */
function outcomeOf(copy: LinkOriginal): 'opened' | 'provisional' | 'unopened' {
  if (copy.outcome === 'unopened') return 'unopened';
  return copy.original.provisional ? 'provisional' : 'opened';
}

function openedOriginal(copy: LinkOriginal): OriginalInput {
  if (copy.outcome !== 'opened') throw new Error('The link did not open.');
  return copy.original;
}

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

describe('a Figma page with no picture, in another language', () => {
  afterEach(restoreEnglishLocale);

  it('is written in it, names the Edit button as the button reads, and keeps the saved name', async () => {
    await activatePseudoLocale();
    const original = figmaOriginal(new URL('https://www.figma.com/'), null);
    // Saved as the artifact's name, which an agent reads back, so it stays English.
    expect(original.name).toBe('Figma file');
    const page = original.files[0];
    const html = 'bytes' in page ? page.bytes.toString('utf8') : '';
    expect(html).toContain(`${PSEUDO_MARKER}Figma file: https://www.figma.com/<br>`);
    expect(html).toContain(`${PSEUDO_MARKER}${PSEUDO_MARKER}Edit asks the agent to rebuild it from Figma.`);
  });
});

describe('originalFromFigma', () => {
  const link = new URL('https://www.figma.com/design/abc/Home');
  const PNG = Buffer.from('png-bytes');

  /** `laterAnswer` is what the page says once it has been up for 3 s. */
  async function copy(options: { picture: boolean; answer?: unknown; laterAnswer?: unknown }) {
    vi.useFakeTimers();
    try {
      const loadedAt = Date.now();
      const guest = {
        mainFrame: {
          executeJavaScript: async () => (Date.now() - loadedAt >= 3_000 ? options.laterAnswer ?? options.answer : options.answer)
            ?? { address: link.href, status: 200, asksForPassword: false },
        },
        capturePage: async () => ({ isEmpty: () => !options.picture, toPNG: () => PNG }),
        getTitle: () => 'Home',
      } as unknown as WebContents;
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read(guest));
      const copying = originalFromFigma({ projectId: 'p', taskId: 't', url: link });
      await vi.advanceTimersByTimeAsync(30_000);
      return await copying;
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    ['a picture of the page itself', true, undefined, 'opened'],
    ['no picture coming back', false, undefined, 'provisional'],
    ['a sign-in page that comes back to the link', true, { address: 'https://login.example.com/?next=https%3A%2F%2Fwww.figma.com%2Fdesign%2Fabc%2FHome', status: 200, asksForPassword: false }, 'unopened'],
    ['a page that asks for a password', true, { address: link.href, status: 200, asksForPassword: true }, 'provisional'],
  ] as const)('tells a link that opened from one that did not: %s', async (_case, picture, answer, expected) => {
    expect(outcomeOf(await copy({ picture, answer }))).toBe(expected);
  });

  it('does not open when Figma sends to its sign-in only once its own scripts run', async () => {
    const signIn = { address: 'https://login.example.com/?next=https%3A%2F%2Fwww.figma.com%2Fdesign%2Fabc%2FHome', status: 200, asksForPassword: false };
    expect(outcomeOf(await copy({ picture: true, laterAnswer: signIn }))).toBe('unopened');
  });

  it('knows a link that answers with an error before it waits for the drawing', async () => {
    vi.useFakeTimers();
    try {
      const guest = {
        mainFrame: { executeJavaScript: async () => ({ address: link.href, status: 404, asksForPassword: false }) },
        capturePage: async () => ({ isEmpty: () => false, toPNG: () => PNG }),
        getTitle: () => 'Home',
      } as unknown as WebContents;
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read(guest));
      let ended: LinkOriginal | null = null;
      void originalFromFigma({ projectId: 'p', taskId: 't', url: link }).then((answer) => { ended = answer; });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ended).toEqual({ outcome: 'unopened' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('originalFromLink', () => {
  function framed(url: string, answer: (script: string) => unknown, framesInSubtree: WebFrameMain[] = []): WebFrameMain {
    return { url, frames: framesInSubtree, framesInSubtree, executeJavaScript: async (script: string) => answer(script) } as unknown as WebFrameMain;
  }

  it('copies the artifact inside claude.ai\'s shell, never the shell, and names it', async () => {
    vi.useFakeTimers();
    try {
      const pageScript = (html: string, title: string, holdsOnlyAFrame: boolean) => (script: string): unknown => {
        if (script.includes('importNode')) return { html, images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title, width: 1280 };
        if (script.includes('innerWidth * 0.9')) return holdsOnlyAFrame;
        return script.includes('project/canvas.json') ? null : [];
      };
      const copyOf = async (content: WebFrameMain) => {
        const main = framed('https://claude.ai/public/artifacts/x', pageScript('The toolbar', 'The toolbar', false), [content]);
        vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({ mainFrame: main, session: {}, isDestroyed: () => false, getTitle: () => 'Unit prices - Claude' } as unknown as WebContents));
        const copying = originalFromLink({ projectId: 'p', taskId: 't', url: new URL('https://claude.ai/public/artifacts/x'), kind: 'claude' });
        await vi.advanceTimersByTimeAsync(30_000);
        const original = openedOriginal(await copying);
        const page = original.files[0];
        return [original.name, 'bytes' in page ? page.bytes.toString('utf8') : ''];
      };
      const shell = 'https://www.claudeusercontent.com/artifact/published';
      const titled = framed('about:srcdoc', pageScript('<h1>Sums</h1>', 'Sums', false));
      const untitled = framed('about:srcdoc', pageScript('<h1>Sums</h1>', '', false));
      // An HTML artifact is a frame in the shell, and keeps its own title when it has one.
      expect(await copyOf(framed(shell, pageScript('', 'Claude User Content', true), [titled]))).toEqual(['Sums', '<h1>Sums</h1>']);
      expect(await copyOf(framed(shell, pageScript('', 'Claude User Content', true), [untitled]))).toEqual(['Unit prices', '<h1>Sums</h1>']);
      // A React one draws in the shell itself, whatever it embeds.
      expect(await copyOf(framed(shell, pageScript('<h1>App</h1>', 'Claude User Content', false), [titled]))).toEqual(['Unit prices', '<h1>App</h1>']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves a page that is no Design canvas as one page with one board, a claude.ai artifact included', async () => {
    vi.useFakeTimers();
    try {
      const pageScript = (text: string) => (script: string): unknown => {
        if (script.includes('importNode')) return { html: `<h1>${text}</h1>`, images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: text, width: 1280 };
        return script.includes('project/canvas.json') ? null : [];
      };
      const content = framed('https://abc.claudeusercontent.com/', pageScript('Pricing table'));
      const main = framed('https://claude.ai/artifact/x', pageScript('The toolbar around it'), [content]);
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({ mainFrame: main, session: {}, isDestroyed: () => false } as unknown as WebContents));
      for (const [kind, name] of [['claude', 'Pricing table'], ['web', 'The toolbar around it']] as const) {
        const copying = originalFromLink({ projectId: 'p', taskId: 't', url: new URL('https://claude.ai/artifact/x'), kind });
        await vi.advanceTimersByTimeAsync(30_000);
        const original = openedOriginal(await copying);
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

  // A link that did not open saves nothing and shows its live page (#1470). A public page with a
  // password field of its own opened, so it is still copied.
  it.each([
    ['the page itself', 'web', {}, 'opened'],
    ['a page with an error answer', 'web', { status: 404 }, 'unopened'],
    ['a page with a password field at the link\'s own address', 'web', { asksForPassword: true }, 'provisional'],
    ['that page with a slash the site added', 'web', { address: 'https://example.com/report/', asksForPassword: true }, 'provisional'],
    ['a sign-in that comes back to the link', 'web', { address: 'https://login.example.com/?next=https%3A%2F%2Fexample.com%2Freport' }, 'unopened'],
    ['a sign-in on the same site that comes back to the path', 'web', { address: 'https://example.com/login?return_to=%2Freport' }, 'unopened'],
    ['a sign-in elsewhere that names no way back', 'web', { address: 'https://example.com/login', asksForPassword: true }, 'unopened'],
    ['a page the site moved', 'web', { address: 'https://example.com/en/report' }, 'opened'],
    ['a moved page with a password field', 'web', { address: 'https://example.com/en/report/', asksForPassword: true }, 'provisional'],
    ['a sign-in whose path only starts with the link\'s letters', 'web', { address: 'https://example.com/report-login', asksForPassword: true }, 'unopened'],
    ['a claude.ai page with no artifact in it', 'claude', {}, 'unopened'],
    // A front page has no path, so a redirect off it is a sign-in only when it names the way back.
    ['a front page with a password field', 'web', { address: 'https://example.com/', asksForPassword: true }, 'provisional', 'https://example.com/'],
    ['a front page that sends everyone to a page with a password field', 'web', { address: 'https://example.com/home', asksForPassword: true }, 'provisional', 'https://example.com/'],
    ['a front page that sends to a sign-in and back', 'web', { address: 'https://login.example.com/?next=https%3A%2F%2Fexample.com%2F' }, 'unopened', 'https://example.com/'],
  ] as const)('tells a link that opened from one that did not: %s', async (_case, kind, answer, expected, link = 'https://example.com/report') => {
    vi.useFakeTimers();
    try {
      const main = framed(link, (script) => {
        if (script.includes('responseStatus')) return { address: link, status: 200, asksForPassword: false, ...answer };
        if (script.includes('importNode')) return { html: '<p>page</p>', images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: 'Page', width: 1280 };
        return [];
      });
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({ mainFrame: main, session: {}, isDestroyed: () => false } as unknown as WebContents));
      const copying = originalFromLink({ projectId: 'p', taskId: 't', url: new URL(link), kind });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(outcomeOf(await copying)).toBe(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a claude.ai page that is still loading', () => {
    const WARM_UP = 'https://abc.claudeusercontent.com/_warmup';
    const CONTENT = 'https://abc.claudeusercontent.com/';
    const SILENT = 'no answer';
    beforeEach(() => {
      vi.useFakeTimers();
      reports.reportHandledMessage.mockClear();
      resetClaudeLayoutReports();
    });
    afterEach(() => { vi.useRealTimers(); });

    /** A page whose content frames are what `framesAt` gives for the time since it loaded. */
    function open(framesAt: (elapsedMs: number) => string[], isDestroyed: () => boolean = () => false) {
      const page = (text: string) => (script: string): unknown => {
        if (script.includes('responseStatus')) return { address: 'https://claude.ai/artifact/x', status: 200, asksForPassword: false };
        if (script.includes('importNode')) return { html: `<h1>${text}</h1>`, images: [], styles: [], attributeStyles: [], base: CONTENT, loaded: [], fontRanges: [], title: text, width: 1280 };
        return script.includes('project/canvas.json') ? null : [];
      };
      const startedAt = Date.now();
      const addresses = () => framesAt(Date.now() - startedAt);
      const main = {
        url: 'https://claude.ai/artifact/x',
        // A page that answers nothing has no frame to find.
        get framesInSubtree() { return addresses().filter((address) => address !== SILENT).map((address) => framed(address, page(address === WARM_UP ? 'Blank' : 'Pricing table'))); },
        executeJavaScript: async (script: string) => {
          if (!script.includes("querySelectorAll('iframe')") || script.includes('importNode')) return page('Around it')(script);
          if (addresses().includes(SILENT)) throw new Error('the page is busy');
          return addresses();
        },
      } as unknown as WebFrameMain;
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({ mainFrame: main, session: {}, isDestroyed } as unknown as WebContents));
      return originalFromLink({ projectId: 'p', taskId: 't', url: new URL('https://claude.ai/artifact/x'), kind: 'claude' });
    }

    it('is known not to open in under 5 s when nothing is being loaded into it', async () => {
      let copy: LinkOriginal | null = null;
      void open((elapsedMs) => (elapsedMs < 600 ? [WARM_UP] : [])).then((answer) => { copy = answer; });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(copy).toEqual({ outcome: 'unopened' });
      // A link this person cannot open is no change to claude.ai's page.
      expect(reports.reportHandledMessage).not.toHaveBeenCalled();
    });

    it('is waited for while it warms up, and copied from its own frame, never the blank one before it', async () => {
      const copying = open((elapsedMs) => [elapsedMs < 7_000 ? WARM_UP : CONTENT]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(openedOriginal(await copying).name).toBe('Pricing table');
      expect(reports.reportHandledMessage).not.toHaveBeenCalled();
    });

    it('does not open when it never gets past warming up, rather than saving the page around it, and says so once', async () => {
      for (const _attempt of [1, 2]) {
        const copying = open(() => [WARM_UP]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await copying).toEqual({ outcome: 'unopened' });
      }
      // The fixed words are all that leaves: no link, no frame's address.
      expect(reports.reportHandledMessage.mock.calls).toEqual([[
        'claude.ai artifact page was not laid out as expected',
        { layout_assumption: 'content_frame_timeout' },
        ['claude-artifact-layout', 'content_frame_timeout'],
      ]]);
    });

    it.each([
      ['never answers', () => [SILENT], () => false],
      ['closed under the wait', () => [WARM_UP], () => true],
    ] as const)('sends nothing for a page that %s, since no frame was seen to stay', async (_case, framesAt, isDestroyed) => {
      const copying = open(framesAt as () => string[], isDestroyed);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await copying).toEqual({ outcome: 'unopened' });
      expect(reports.reportHandledMessage).not.toHaveBeenCalled();
    });
  });

  describe('the page claude.ai draws an artifact in', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      reports.reportHandledMessage.mockClear();
      resetClaudeLayoutReports();
    });
    afterEach(() => { vi.useRealTimers(); });

    /** A copy whose page answers the shell question with `holdsAnother`. What the question finds is tested in a browser. */
    async function copy(kind: 'claude' | 'web', holdsAnother: () => unknown, isDestroyed: () => boolean = () => false) {
      const page = (script: string): unknown => {
        if (script.includes('Claude User Content')) return holdsAnother();
        if (script.includes('importNode')) return { html: '<h1>Zebra secret</h1>', images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: 'Zebra secret', width: 1280 };
        return script.includes('project/canvas.json') ? null : [];
      };
      const main = framed('https://claude.ai/public/artifacts/x', page, [framed('https://abc.claudeusercontent.com/', page)]);
      vi.mocked(withSnapshotPage).mockImplementation(async (_options, read) => read({ mainFrame: main, session: {}, isDestroyed } as unknown as WebContents));
      const copying = originalFromLink({ projectId: 'p', taskId: 't', url: new URL('https://claude.ai/public/artifacts/x'), kind });
      await vi.advanceTimersByTimeAsync(40_000);
      return openedOriginal(await copying).name;
    }

    it('is reported once when it holds the artifact in a new way, and the copy still goes on', async () => {
      expect(await copy('claude', () => true)).toBe('Zebra secret');
      expect(await copy('claude', () => true)).toBe('Zebra secret');
      // The fixed words are all that leaves: no link, no title, nothing on the page.
      expect(reports.reportHandledMessage.mock.calls).toEqual([[
        'claude.ai artifact page was not laid out as expected',
        { layout_assumption: 'shell_layout' },
        ['claude-artifact-layout', 'shell_layout'],
      ]]);
    });

    it.each([
      ['is laid out as it was', 'claude', () => false],
      ['never answers', 'claude', () => new Promise(() => {})],
      ['throws as it goes away', 'claude', () => { throw new Error('gone'); }],
      ['is not claude.ai\'s', 'web', () => true],
    ] as const)('sends nothing when it %s, and the copy still goes on', async (_case, kind, holdsAnother) => {
      expect(await copy(kind, holdsAnother)).toBe('Zebra secret');
      expect(reports.reportHandledMessage).not.toHaveBeenCalled();
    });
  });

  describe('a claude.ai Design canvas', () => {
    const canvasFiles = [{ path: 'board-1.html', bytes: Buffer.from('<p>one</p>') }];
    const pageAnswer = (script: string): unknown => (script.includes('importNode') ? { html: '<h1>Page</h1>', images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: 'Page', width: 1280 } : null);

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
      const original = openedOriginal(await copy('claude', true, pageTitle));
      expect(original).toMatchObject({ name: expectedName, kind: 'claude', url: 'https://claude.ai/design/x', files: canvasFiles });
    });

    it('is never looked for in a claude.ai page with no content frame, which did not open, or in a link that is not claude.ai, which saves as one page', async () => {
      expect(await copy('claude', false)).toEqual({ outcome: 'unopened' });
      expect(openedOriginal(await copy('web', true)).files.map((file) => file.path)).toEqual(['index.html', 'canvas.json']);
      expect(originalFromClaudeCanvas).not.toHaveBeenCalled();
    });
  });
});

describe('inlineFiles', () => {
  const MEGABYTE = 1024 * 1024;

  function respond(bytes: Buffer, contentType?: string): Response {
    return new Response(new Uint8Array(bytes), { headers: contentType === undefined ? {} : { 'content-type': contentType } });
  }

  function sessionFetching(answer: (address: string) => Response) {
    const fetch = vi.fn(async (address: string) => answer(address));
    return { session: { fetch } as unknown as Session, fetch };
  }

  const pageOf = (images: string[]) => ({
    html: `<html>${images.map((_, index) => `<img src="kng-image-${index}">`).join('')}</html>`,
    images,
    styles: [],
    attributeStyles: [],
    base: 'https://example.com/',
    loaded: [],
    fontRanges: [],
    title: 'Page',
    width: 1280,
  });

  const dataUrl = (text: string, type = 'image/png') => `data:${type};base64,${Buffer.from(text).toString('base64')}`;

  it('fetches only http and https addresses', async () => {
    const { session, fetch } = sessionFetching((address) => respond(Buffer.from(address), 'image/png'));
    const html = await inlineFiles(session, pageOf([
      'file:///C:/Users/dev/secret.png', 'blob:https://example.com/1', 'https://example.com/a.png', 'http://example.com/b.png', 'ftp://example.com/c.png',
    ]));
    expect(fetch.mock.calls.map((call) => call[0]).sort()).toEqual(['http://example.com/b.png', 'https://example.com/a.png']);
    expect(html).toBe(`<html><img src=""><img src=""><img src="${dataUrl('https://example.com/a.png')}"><img src="${dataUrl('http://example.com/b.png')}"><img src=""></html>`);
  });

  it('starts no further fetch once the bytes taken pass 30 MB', async () => {
    // Eight images, six asked for at once: the first answer is over the cap, so the other two never start.
    const { session, fetch } = sessionFetching((address) => respond(address.endsWith('/0.png') ? Buffer.alloc(31 * MEGABYTE) : Buffer.from('small'), 'image/png'));
    const html = await inlineFiles(session, pageOf(Array.from({ length: 8 }, (_, index) => `https://example.com/${index}.png`)));
    expect(fetch).toHaveBeenCalledTimes(6);
    // The cap is spent, so no image after it is kept, asked for or not.
    expect(html).toBe(`<html>${'<img src="">'.repeat(8)}</html>`);
  });

  it('asks for at most 80 images and leaves the rest of the page blank', async () => {
    const { session, fetch } = sessionFetching(() => respond(Buffer.from('p'), 'image/png'));
    const html = await inlineFiles(session, pageOf(Array.from({ length: 85 }, (_, index) => `https://example.com/${index}.png`)));
    expect(fetch).toHaveBeenCalledTimes(80);
    expect(html).not.toContain('kng-image-');
    expect(html.match(/<img src="data:image\/png;base64,/g)).toHaveLength(80);
    expect(html.match(/<img src="">/g)).toHaveLength(5);
  });

  it('writes a response type that is not a plain media type as image/png, so nothing of the header reaches the page', async () => {
    const hostile = 'image/png" onerror="alert(1)';
    const { session } = sessionFetching((address) => respond(Buffer.from('pixels'), address.includes('hostile') ? hostile : address.includes('webp') ? 'image/webp; charset=binary' : undefined));
    const html = await inlineFiles(session, pageOf(['https://example.com/hostile.png', 'https://example.com/a.webp', 'https://example.com/none.png']));
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('alert');
    expect(html).toContain(`<img src="${dataUrl('pixels', 'image/png')}"><img src="${dataUrl('pixels', 'image/webp')}"><img src="${dataUrl('pixels', 'image/png')}">`);
  });

  it('takes from another site\'s stylesheet only the font slices the page drew with', async () => {
    const face = (name: string, range: string) => `@font-face { font-family: Sample; src: url(${name}.woff2) format('woff2'); unicode-range: ${range}; }`;
    const { session, fetch } = sessionFetching((address) => (address.endsWith('.css')
      ? respond(Buffer.from([face('cyrillic', 'U+0400-045F'), face('latin', 'U+0000-00FF, U+0131'), face('wild', 'U+4??')].join('\n')), 'text/css')
      : respond(Buffer.from('font'), 'font/woff2')));
    const html = await inlineFiles(session, {
      ...pageOf([]), html: '<style data-kng="0"></style>', styles: [{ css: null, base: 'https://fonts.test/v1/sample.css', conditions: ['@media screen'], root: 0 }],
      fontRanges: ['U+0-FF, U+131', 'U+400-4FF'],
    });
    expect(fetch.mock.calls.map((call) => call[0])).toEqual(['https://fonts.test/v1/sample.css', 'https://fonts.test/v1/latin.woff2', 'https://fonts.test/v1/wild.woff2']);
    expect(html).toMatch(/^<style>@media screen \{/);
    expect(html.match(/url\("data:font\/woff2;base64,/g)).toHaveLength(2);
  });

  it('puts each image at its own token in one pass, so image 1 never takes the place of image 10', async () => {
    const { session } = sessionFetching((address) => respond(Buffer.from(`bytes of ${address.split('/').pop()}`), 'image/png'));
    const html = await inlineFiles(session, pageOf(Array.from({ length: 11 }, (_, index) => `https://example.com/${index}`)));
    const sources = [...html.matchAll(/<img src="([^"]*)">/g)].map((match) => match[1]);
    expect(sources).toEqual(Array.from({ length: 11 }, (_, index) => dataUrl(`bytes of ${index}`)));
  });

  describe('the box in place of an embedded frame', () => {
    afterEach(restoreEnglishLocale);
    const box = (host: string) => `<div data-kangentic-left-out="${host}" style="width:10px">`;
    const framesPage = () => ({ ...pageOf([]), html: `<body>${box('videos.test')}</div>${box('')}</div></body>` });

    it('says in the app\'s language that its content was not copied, and names the site it has', async () => {
      const { session } = sessionFetching(() => respond(Buffer.from('')));
      expect(await inlineFiles(session, framesPage()))
        .toBe(`<body>${box('videos.test')}Embedded content was not copied (videos.test)</div>${box('')}Embedded content was not copied</div></body>`);
      await activatePseudoLocale();
      expect(await inlineFiles(session, framesPage()))
        .toBe(`<body>${box('videos.test')}${PSEUDO_MARKER}Embedded content was not copied (videos.test)</div>${box('')}${PSEUDO_MARKER}Embedded content was not copied</div></body>`);
    });

    it('writes a translation as text, never as markup', async () => {
      i18n.loadAndActivate({ locale: 'de', messages: { [msg`Embedded content was not copied`.id]: '<script>x</script> & mehr' } });
      const { session } = sessionFetching(() => respond(Buffer.from('')));
      expect(await inlineFiles(session, framesPage())).toContain(`${box('')}&lt;script&gt;x&lt;/script&gt; &amp; mehr</div>`);
    });
  });

  describe('the files a page\'s own styles name', () => {
    const styleOf = (css: string) => ({ css, base: 'https://example.com/site.css', conditions: [] as string[], root: 0 });
    const styledPage = (css: string, loaded: string[] | null) => ({ ...pageOf([]), html: '<style data-kng="0"></style>', styles: [styleOf(css)], loaded });
    const fetchedAddresses = (fetch: { mock: { calls: unknown[][] } }) => fetch.mock.calls.map((call) => call[0]);

    it('fetches every file a style names when the page has no usable timing list, and only the listed ones when it has one', async () => {
      const css = '.a{background:url(a.png)} .b{background:url(b.png)}';
      const answer = () => respond(Buffer.from('pixels'), 'image/png');

      const withoutList = sessionFetching(answer);
      await inlineFiles(withoutList.session, styledPage(css, null));
      expect(fetchedAddresses(withoutList.fetch).sort()).toEqual(['https://example.com/a.png', 'https://example.com/b.png']);

      // A list that lacks a file is a statement that the page did not load it, not that the list is short.
      const withList = sessionFetching(answer);
      await inlineFiles(withList.session, styledPage(css, ['https://example.com/a.png#part']));
      expect(fetchedAddresses(withList.fetch)).toEqual(['https://example.com/a.png']);

      const withEmptyList = sessionFetching(answer);
      await inlineFiles(withEmptyList.session, styledPage(css, []));
      expect(withEmptyList.fetch).not.toHaveBeenCalled();
    });

    it('asks for at most 80 of the files its styles name', async () => {
      const css = Array.from({ length: 85 }, (_, index) => `.n${index}{background:url(f${index}.png)}`).join('\n');
      const { session, fetch } = sessionFetching(() => respond(Buffer.from('p'), 'image/png'));
      await inlineFiles(session, styledPage(css, null));
      expect(fetch).toHaveBeenCalledTimes(80);
    });
  });

  describe('@import in a sheet of another site', () => {
    const MAIN = 'https://fonts.test/v1/main.css';
    const sheetPage = (): ReturnType<typeof pageOf> => ({
      ...pageOf([]), html: '<style data-kng="0"></style>', styles: [{ css: null, base: MAIN, conditions: [], root: 0 }],
    });
    const sheetsAnswering = (sheets: Record<string, string>) => sessionFetching((address) => (address in sheets
      ? respond(Buffer.from(sheets[address]), 'text/css')
      : respond(Buffer.from('pixels'), 'image/png')));

    it('writes the imported rules in the import\'s place, under its layer, feature and media condition, counting urls from the imported sheet', async () => {
      const { session, fetch } = sheetsAnswering({
        [MAIN]: '.before{order:1}\n@import url("parts/a.css") layer(theme) supports(display:grid) screen and (min-width:600px);\n.after{order:3}',
        'https://fonts.test/v1/parts/a.css': '@import "../shared/b.css";\n.a{background:url(img/a.png)}',
        'https://fonts.test/v1/shared/b.css': '.b{order:2}',
      });
      const html = await inlineFiles(session, sheetPage());

      const wrapped = '@layer theme {\n@supports (display:grid) {\n@media screen and (min-width:600px) {\n';
      expect(html).toContain(wrapped);
      expect(html.indexOf('.before')).toBeLessThan(html.indexOf(wrapped));
      expect(html.indexOf(wrapped)).toBeLessThan(html.indexOf('.a{'));
      expect(html.indexOf('.a{')).toBeLessThan(html.indexOf('.after'));
      // The nested import and the picture count from the sheet that names them, not from the page or the sheet that imported it.
      expect(fetchedAddresses(fetch)).toContain('https://fonts.test/v1/shared/b.css');
      expect(fetchedAddresses(fetch)).toContain('https://fonts.test/v1/parts/img/a.png');
      expect(html).toContain('.b{order:2}');
      expect(html).toMatch(/\.a\{background:url\("data:image\/png;base64,/);
      expect(html).not.toContain('@import');
    });

    it('ends an import cycle and repeats nothing', async () => {
      const { session } = sheetsAnswering({
        [MAIN]: '@import "a.css";\n.main{order:0}',
        'https://fonts.test/v1/a.css': '@import "b.css";\n.rule-a{order:1}',
        'https://fonts.test/v1/b.css': '@import "a.css";\n@import "main.css";\n.rule-b{order:2}',
      });
      const html = await inlineFiles(session, sheetPage());
      expect(html.match(/\.rule-a\{/g)).toHaveLength(1);
      expect(html.match(/\.rule-b\{/g)).toHaveLength(1);
      expect(html.match(/\.main\{/g)).toHaveLength(1);
    });

    it('follows nested imports four levels deep and no further', async () => {
      const sheets: Record<string, string> = { [MAIN]: '@import "s1.css";\n.r0{order:0}' };
      for (let level = 1; level <= 7; level += 1) sheets[`https://fonts.test/v1/s${level}.css`] = `@import "s${level + 1}.css";\n.r${level}{order:${level}}`;
      const { session, fetch } = sheetsAnswering(sheets);
      const html = await inlineFiles(session, sheetPage());
      for (let level = 0; level <= 4; level += 1) expect(html).toContain(`.r${level}{`);
      expect(html).not.toContain('.r5{');
      expect(fetchedAddresses(fetch)).not.toContain('https://fonts.test/v1/s5.css');
    });

    function fetchedAddresses(fetch: { mock: { calls: unknown[][] } }): unknown[] {
      return fetch.mock.calls.map((call) => call[0]);
    }
  });

  describe('the 30 MB budget of every file a page takes', () => {
    /** A response of `chunkCount` chunks of 1 MB, read only as asked for. */
    function streamed(chunkCount: number, headers: Record<string, string> = {}) {
      const state = { pulled: 0, cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          state.pulled += 1;
          if (state.pulled > chunkCount) controller.close();
          else controller.enqueue(new Uint8Array(MEGABYTE));
        },
        cancel() { state.cancelled = true; },
      }, { highWaterMark: 0 });
      return { state, response: new Response(body, { headers: { 'content-type': 'image/png', ...headers } }) };
    }

    it('refuses a response whose Content-Length is over what is left, without reading its body', async () => {
      const { state, response } = streamed(40, { 'content-length': String(31 * MEGABYTE) });
      const { session } = sessionFetching((address) => (address.endsWith('/big.png') ? response : respond(Buffer.from('small'), 'image/png')));
      const html = await inlineFiles(session, pageOf(['https://example.com/big.png', 'https://example.com/small.png']));
      expect(state.pulled).toBe(0);
      expect(state.cancelled).toBe(true);
      // A refused file costs the page nothing else.
      expect(html).toBe(`<html><img src=""><img src="${dataUrl('small')}"></html>`);
    });

    it.each([
      ['sends no Content-Length', {}],
      ['lies about its Content-Length', { 'content-length': '10' }],
    ])('cuts off a response that %s once the running total passes 30 MB', async (_name, headers) => {
      const { state, response } = streamed(40, headers);
      const { session } = sessionFetching(() => response);
      const html = await inlineFiles(session, pageOf(['https://example.com/endless.png']));
      expect(html).toBe('<html><img src=""></html>');
      expect(state.cancelled).toBe(true);
      // The 31st megabyte is the first past the budget; nothing after it is read.
      expect(state.pulled).toBe(31);
    });

    it('counts a stylesheet toward the same total as the images', async () => {
      const sheetAddress = 'https://fonts.test/v1/big.css';
      const page = () => ({ ...pageOf([]), html: '<style data-kng="0"></style>', styles: [{ css: null, base: sheetAddress, conditions: [], root: 0 }], loaded: null });
      const imageOf = (megabytes: number) => respond(Buffer.alloc(megabytes * MEGABYTE), 'image/png');
      const sessionWith = (sheetBytes: number) => sessionFetching((address) => (address === sheetAddress
        ? respond(Buffer.from(`.a{background:url(a.png)}/*${'x'.repeat(sheetBytes)}*/`), 'text/css')
        : imageOf(11)));

      // The sheet is 20 MB: 11 MB more is over the budget and the picture is left blank.
      const big = sessionWith(20 * MEGABYTE);
      const withBigSheet = await inlineFiles(big.session, page());
      expect(big.fetch).toHaveBeenCalledTimes(2);
      expect(withBigSheet).toContain('url("data:,")');

      // The same picture beside a small sheet is kept, so the blank above is the sheet's weight.
      const small = sessionWith(1000);
      const withSmallSheet = await inlineFiles(small.session, page());
      expect(withSmallSheet).toContain('url("data:image/png;base64,');
    });
  });
});
