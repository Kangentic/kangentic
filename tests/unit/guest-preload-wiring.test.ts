/**
 * The guest preload is what keeps a sign-in page's passkey autofill request from
 * opening Windows' "Choose a passkey" dialog in a person's pane (decision 51).
 * Each case pins one link the dialog comes back through if it breaks:
 * - the registration on every guest Session, once per Session;
 * - the preload exposing nothing to the page it runs in;
 * - both the release build and `npm start` building it where main looks for it;
 * - every frame of a guest running it, which is the subframe opt-in.
 * Whether Chromium runs it before a page's first script is Windows-only and
 * measured by `scripts/probe-passkey-dialog.js`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Session } from 'electron';
import { installEmbeddedBrowserSessionPolicy, guestPreloadPath, GUEST_PRELOAD_ID } from '../../src/main/browser/guest-session-policy';

vi.mock('../../src/main/browser/webview-download-policy', () => ({
  installWebviewDownloadPolicy: vi.fn(),
}));

const REPO_ROOT = path.join(__dirname, '..', '..');
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf-8');

interface FakeSession {
  setPermissionRequestHandler: ReturnType<typeof vi.fn>;
  setPermissionCheckHandler: ReturnType<typeof vi.fn>;
  registerPreloadScript: ReturnType<typeof vi.fn>;
}

function fakeSession(): FakeSession {
  return {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    registerPreloadScript: vi.fn(() => GUEST_PRELOAD_ID),
  };
}

const asSession = (fake: FakeSession): Session => fake as unknown as Session;

describe('the guest preload registration', () => {
  let session: FakeSession;
  beforeEach(() => { session = fakeSession(); });

  it('registers the bundled guest preload as a frame preload on the guest session', () => {
    installEmbeddedBrowserSessionPolicy(asSession(session));
    expect(session.registerPreloadScript).toHaveBeenCalledTimes(1);
    expect(session.registerPreloadScript).toHaveBeenCalledWith({ type: 'frame', id: GUEST_PRELOAD_ID, filePath: guestPreloadPath() });
    expect(path.isAbsolute(guestPreloadPath())).toBe(true);
    expect(path.basename(guestPreloadPath())).toBe('guest-preload.js');
  });

  // Electron throws on a second registration with the same id, and every guest on a task's jar
  // (the pane, its popups, a pop-out, a lane) calls the policy for the same Session.
  it('registers once per session, however many guests share it', () => {
    installEmbeddedBrowserSessionPolicy(asSession(session));
    installEmbeddedBrowserSessionPolicy(asSession(session));
    expect(session.registerPreloadScript).toHaveBeenCalledTimes(1);

    const otherJar = fakeSession();
    installEmbeddedBrowserSessionPolicy(asSession(otherJar));
    expect(otherJar.registerPreloadScript).toHaveBeenCalledTimes(1);
  });
});

describe('the guest preload source', () => {
  // Comments stripped: the file's header names what it must not call.
  const preloadSource = read('src/preload/guest-preload.ts').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const shimSource = read('src/preload/passkey-conditional-shim.ts');
  const importsOf = (source: string): string[] => [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1]);

  // It runs in a user's page. Anything it put in the page's world would be a Kangentic API
  // any site could call.
  it('exposes nothing to the page', () => {
    expect(preloadSource).not.toMatch(/exposeInMainWorld|exposeInIsolatedWorld|ipcRenderer|webFrame/);
    expect(preloadSource).toMatch(/contextBridge\.executeInMainWorld\(\{\s*func:\s*suppressConditionalMediation\s*\}\)/);
  });

  it('imports only electron and the shim, and the shim imports nothing', () => {
    expect(importsOf(preloadSource).sort()).toEqual(['./passkey-conditional-shim', 'electron']);
    expect(importsOf(shimSource)).toEqual([]);
  });
});

describe('the guest preload build', () => {
  // main looks for it beside its own bundle; a build that skips it leaves every guest
  // Session pointing at a missing file, and the dialog back.
  // Comments are stripped first: a commented-out entry, or a comment that names the paths,
  // must not satisfy the pin. Each entry must pair the source with the output inside one object.
  const withoutComments = (text: string): string => text
    .replace(/\\/g, '/')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');

  it.each([
    ['scripts/dev.js', /\{[^{}]*entry:\s*'src\/preload\/guest-preload\.ts'[^{}]*outfile:\s*'\.vite\/build\/guest-preload\.js'[^{}]*\}/],
    ['scripts/build.js', /\{[^{}]*?src\/preload\/guest-preload\.ts[^{}]{0,200}?\.vite\/build\/guest-preload\.js[^{}]*\}/],
  ])('%s bundles it to .vite/build/guest-preload.js', (script, entryPattern) => {
    expect(withoutComments(read(script))).toMatch(entryPattern);
  });
});

describe('every frame of a guest runs the preload', () => {
  // Measured on Electron 45: without the opt-in, a same-origin iframe's autofill request opened
  // Windows' dialog. The popup's half is pinned in window-open-policy.test.ts, the lane's in
  // browser-lane-manager.test.ts.
  it('will-attach-webview opts the guest in, keeps it sandboxed, and still strips a renderer preload', () => {
    const indexSource = read('src/main/index.ts');
    // Both anchors must exist and be in order, or a moved anchor would widen the slice to the whole file.
    const start = indexSource.indexOf("'will-attach-webview'");
    const end = indexSource.indexOf('let allowed: boolean;');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const attachBlock = indexSource.slice(start, end);
    expect(attachBlock).toMatch(/webPreferences\.nodeIntegrationInSubFrames\s*=\s*true/);
    expect(attachBlock).toMatch(/webPreferences\.sandbox\s*=\s*true/);
    expect(attachBlock).toMatch(/webPreferences\.nodeIntegration\s*=\s*false/);
    expect(attachBlock).toMatch(/delete\s*\(?\s*webPreferences[^.]*\)?\.preload/);
  });
});
