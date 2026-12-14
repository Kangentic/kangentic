/**
 * The right-click text menu (src/main/text-context-menu.ts).
 *
 * What a user loses if it breaks: Copy greyed out over a terminal that holds a
 * selection (Chromium reports canCopy false over xterm's canvas), a Paste that
 * offers itself where nothing can be pasted, or a Copy or Select All that acts
 * on the page instead of the terminal or the diff editor under the pointer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextMenuParams, MenuItemConstructorOptions, WebContents } from 'electron';

const mocks = vi.hoisted(() => ({
  buildFromTemplate: vi.fn((template: unknown) => ({ template })),
  showNativeContextMenu: vi.fn(),
}));

vi.mock('electron', () => ({ Menu: { buildFromTemplate: mocks.buildFromTemplate } }));
vi.mock('../../src/main/native-context-menu', () => ({ showNativeContextMenu: mocks.showNativeContextMenu }));
vi.mock('../../src/main/i18n/main-i18n', () => ({
  translateText: (descriptor: { message?: string; id?: string }) => descriptor.message ?? descriptor.id ?? '',
}));

import { showTextContextMenu } from '../../src/main/text-context-menu';

function paramsOf(editFlags: { canCopy: boolean; canPaste: boolean }): ContextMenuParams {
  return { x: 12, y: 34, editFlags } as unknown as ContextMenuParams;
}

function makeWebContents() {
  return { executeJavaScript: vi.fn(), paste: vi.fn() };
}

function builtTemplate(): MenuItemConstructorOptions[] {
  return mocks.buildFromTemplate.mock.calls[0][0] as MenuItemConstructorOptions[];
}

function itemLabelled(label: string): MenuItemConstructorOptions {
  const item = builtTemplate().find((candidate) => candidate.label === label);
  if (!item) throw new Error(`no menu item labelled ${label}`);
  return item;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('showTextContextMenu', () => {
  it('offers Copy, Paste and Select All in one menu shown as the edit menu', () => {
    showTextContextMenu(makeWebContents() as unknown as WebContents, paramsOf({ canCopy: true, canPaste: true }));

    expect(builtTemplate().filter((item) => item.type !== 'separator').map((item) => item.label)).toEqual(['Copy', 'Paste', 'Select All']);
    expect(mocks.showNativeContextMenu).toHaveBeenCalledWith(expect.anything(), 'edit');
  });

  it('keeps Copy enabled when Chromium reports nothing to copy, as over a terminal canvas holding a selection', () => {
    showTextContextMenu(makeWebContents() as unknown as WebContents, paramsOf({ canCopy: false, canPaste: false }));

    expect(itemLabelled('Copy').enabled).toBe(true);
  });

  it('enables Paste only where the page can paste', () => {
    showTextContextMenu(makeWebContents() as unknown as WebContents, paramsOf({ canCopy: false, canPaste: false }));
    expect(itemLabelled('Paste').enabled).toBe(false);

    mocks.buildFromTemplate.mockClear();
    showTextContextMenu(makeWebContents() as unknown as WebContents, paramsOf({ canCopy: false, canPaste: true }));
    expect(itemLabelled('Paste').enabled).toBe(true);
  });

  it('routes Copy and Select All at the clicked point to the terminal or the diff editor, else the document', () => {
    const webContents = makeWebContents();
    showTextContextMenu(webContents as unknown as WebContents, paramsOf({ canCopy: true, canPaste: true }));

    (itemLabelled('Copy').click as () => void)();
    (itemLabelled('Select All').click as () => void)();

    const [copyScript, selectAllScript] = webContents.executeJavaScript.mock.calls.map(([script]) => String(script));
    expect(copyScript).toContain('elementFromPoint(12, 34)');
    expect(copyScript).toContain('terminal-copy');
    expect(copyScript).toContain('diff-copy');
    expect(copyScript).toContain("execCommand('copy')");
    expect(selectAllScript).toContain('terminal-select-all');
    expect(selectAllScript).toContain('diff-select-all');
    expect(selectAllScript).toContain("execCommand('selectAll')");
  });

  it('pastes into the page, and tells a terminal under the pointer to take it', () => {
    const webContents = makeWebContents();
    showTextContextMenu(webContents as unknown as WebContents, paramsOf({ canCopy: true, canPaste: true }));

    (itemLabelled('Paste').click as () => void)();

    expect(String(webContents.executeJavaScript.mock.calls[0][0])).toContain('terminal-paste');
    expect(webContents.paste).toHaveBeenCalledTimes(1);
  });
});
