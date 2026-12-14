/**
 * `src/main/index.ts` cannot be imported (it boots Electron), so the one Design agent and live link wiring
 * that lives only there is pinned by reading its text. Every other site is driven for real in its own test.
 *
 * What a user loses if it breaks: an Escape typed into a live link board's page, which a guest never hands to
 * the app's document, stops leaving live, so the owner is stuck in the page.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const indexSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf8');

describe('an Escape typed into a live link guest', () => {
  // The branch, from the guest check to its return.
  const start = indexSource.indexOf('isLiveLinkGuest(contents.id)');
  const branch = indexSource.slice(start, indexSource.indexOf('return;', start) + 'return;'.length);

  it('is found in the input handler', () => {
    expect(start).toBeGreaterThan(-1);
  });

  it('is taken only for Escape that is not part of a composition, and the page never sees it', () => {
    expect(branch).toMatch(/liveLinkGuest && input\.key === 'Escape' && !input\.isComposing/);
    expect(branch).toContain('inputEvent.preventDefault()');
  });

  it('is sent to the renderer of the guest\'s host window with the guest id, unless that window is gone', () => {
    expect(branch).toContain('BrowserWindow.fromWebContents(contents.hostWebContents ?? contents)');
    expect(branch).toMatch(/!liveLinkHostWindow\.isDestroyed\(\)/);
    expect(branch).toMatch(/!liveLinkHostWindow\.webContents\.isDestroyed\(\)/);
    expect(branch).toContain('liveLinkHostWindow.webContents.send(IPC.ARTIFACTS_LIVE_LINK_ESCAPE, contents.id)');
  });

  it('runs before the pane shortcut, which a live link guest never takes', () => {
    const shortcutAt = indexSource.indexOf('guestShortcutFor(input, process.platform)');
    expect(start).toBeLessThan(shortcutAt);
    expect(indexSource).toMatch(/isArtifactViewerGuest \|\| liveLinkGuest \? null : guestShortcutFor/);
  });
});
