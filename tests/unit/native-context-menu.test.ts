/**
 * The native context-menu tracker is what lets a dev right-click say which of
 * main's menus opened and close it. If it forgets a menu, the click reports
 * "the page handled it" while a native popup sits on screen; if it keeps one
 * past its close, the next click reports a menu that is gone.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Menu } from 'electron';
import {
  closeNativeContextMenu,
  currentNativeContextMenu,
  showNativeContextMenu,
} from '../../src/main/native-context-menu';

function fakeMenu(labels: string[]) {
  let closeCallback: (() => void) | undefined;
  const menu = {
    items: labels.map((label) => (label === '-' ? { type: 'separator', label: '' } : { type: 'normal', label })),
    popup: vi.fn((options: { callback?: () => void }) => { closeCallback = options.callback; }),
    closePopup: vi.fn(() => closeCallback?.()),
  };
  return { menu: menu as unknown as Menu, spies: menu, closeByUser: () => closeCallback?.() };
}

afterEach(() => {
  closeNativeContextMenu();
});

function sourceFilesUnder(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFilesUnder(entryPath);
    return /\.(ts|tsx|js)$/.test(entry.name) ? [entryPath] : [];
  });
}

describe('native context menu convention', () => {
  it('no main file pops a Menu up except through showNativeContextMenu', () => {
    // A menu popped up elsewhere is one the dev right-click cannot see or close.
    const mainRoot = path.join(__dirname, '..', '..', 'src', 'main');
    const trackerFile = path.join(mainRoot, 'native-context-menu.ts');
    const offenders = sourceFilesUnder(mainRoot)
      .filter((file) => file !== trackerFile)
      .filter((file) => {
        const withoutComments = fs
          .readFileSync(file, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        return /\.popup\(/.test(withoutComments);
      })
      .map((file) => path.relative(mainRoot, file));

    expect(offenders).toEqual([]);
  });
});

describe('native context menu tracker', () => {
  it('records the menu it shows, labels without separators', () => {
    const { menu, spies } = fakeMenu(['Copy Image', 'Copy', '-', 'Select All']);

    showNativeContextMenu(menu, 'image');

    expect(spies.popup).toHaveBeenCalledOnce();
    expect(currentNativeContextMenu()).toMatchObject({ kind: 'image', labels: ['Copy Image', 'Copy', 'Select All'] });
  });

  it('forgets the menu once the user closes it', () => {
    const { menu, closeByUser } = fakeMenu(['Copy']);

    showNativeContextMenu(menu, 'edit');
    closeByUser();

    expect(currentNativeContextMenu()).toBeNull();
  });

  it('closes the open menu on request, and says when none was open', () => {
    const { menu, spies } = fakeMenu(['Copy']);
    showNativeContextMenu(menu, 'edit');

    expect(closeNativeContextMenu()).toBe(true);
    expect(spies.closePopup).toHaveBeenCalledOnce();
    expect(currentNativeContextMenu()).toBeNull();
    expect(closeNativeContextMenu()).toBe(false);
  });

  it('a late close of a replaced menu leaves the newer one recorded', () => {
    const first = fakeMenu(['Copy']);
    const second = fakeMenu(['Copy Image']);

    showNativeContextMenu(first.menu, 'edit');
    showNativeContextMenu(second.menu, 'image');
    first.closeByUser();

    expect(currentNativeContextMenu()).toMatchObject({ kind: 'image' });
  });
});
