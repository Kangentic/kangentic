import { Menu, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from './i18n/main-i18n';
import { showNativeContextMenu } from './native-context-menu';

/**
 * The right-click menu with Copy, Paste, and Select All, for the main window and
 * every popped-out one. When the click lands inside a terminal or a Monaco
 * diff editor, Copy and Select All are dispatched as CustomEvents the
 * renderer's own handlers act on: document.execCommand is unreliable for Copy
 * there (Menu.popup steals document focus before the click handler runs) and
 * simply does not work for Select All (Monaco keeps its own selection model
 * entirely outside the browser's native document Selection, so
 * execCommand('selectAll') is a no-op over it). Everywhere else falls back to
 * the document's native execCommand.
 */
export function showTextContextMenu(webContents: WebContents, params: ContextMenuParams): void {
  const { x, y } = params;

  const template: MenuItemConstructorOptions[] = [];

  template.push(
    {
      label: translateText(msg({ message: 'Copy', context: 'Action' })),
      accelerator: 'CmdOrCtrl+C',
      // Always on: over a terminal's canvas Chromium reports canCopy false while xterm holds a selection.
      enabled: true,
      click: () => {
        webContents.executeJavaScript(`
          (function() {
            var el = document.elementFromPoint(${x}, ${y});
            if (el && el.closest('.xterm')) {
              window.dispatchEvent(new CustomEvent('terminal-copy', { detail: { x: ${x}, y: ${y} } }));
            } else if (el && el.closest('.monaco-diff-editor')) {
              window.dispatchEvent(new CustomEvent('diff-copy', { detail: { x: ${x}, y: ${y} } }));
            } else {
              document.execCommand('copy');
            }
          })()
        `);
      },
    },
    {
      label: translateText(msg`Paste`),
      accelerator: 'CmdOrCtrl+V',
      enabled: params.editFlags.canPaste,
      click: () => {
        webContents.executeJavaScript(`
          (function() {
            var el = document.elementFromPoint(${x}, ${y});
            if (el && el.closest('.xterm')) {
              window.dispatchEvent(new CustomEvent('terminal-paste', { detail: { x: ${x}, y: ${y} } }));
            }
          })()
        `);
        webContents.paste();
      },
    },
    { type: 'separator' },
    {
      label: translateText(msg`Select All`),
      accelerator: 'CmdOrCtrl+A',
      click: () => {
        webContents.executeJavaScript(`
          (function() {
            var el = document.elementFromPoint(${x}, ${y});
            if (el && el.closest('.xterm')) {
              window.dispatchEvent(new CustomEvent('terminal-select-all', { detail: { x: ${x}, y: ${y} } }));
            } else if (el && el.closest('.monaco-diff-editor')) {
              window.dispatchEvent(new CustomEvent('diff-select-all', { detail: { x: ${x}, y: ${y} } }));
            } else {
              document.execCommand('selectAll');
            }
          })()
        `);
      },
    },
  );

  showNativeContextMenu(Menu.buildFromTemplate(template), 'edit');
}
