// The worker config the real pane imports too (see ChangesFileDiffPane.tsx).
import '../../monacoConfig';
import * as monaco from 'monaco-editor';
import { reportRendererFailure } from '../../utils/renderer-failure';

/** How long the throwaway editor may wait for its diff before it is disposed anyway. */
const PREWARM_DIFF_TIMEOUT_MS = 5000;

/**
 * Build one diff editor, let it compute one diff, and throw it away. Called in
 * a warm 'changes-file' window, which nobody sees.
 *
 * Loading the pane's chunk leaves three things for the first real diff: Monaco
 * builds its editor services on the first editor, the first `createDiffEditor`
 * lays out and measures its fonts, and the first diff starts the editor worker.
 * Doing each once here means the window an open adopts has them done.
 *
 * It lives in the Monaco chunk, behind a dynamic import, so nothing in the
 * entry's static closure reaches Monaco (`scripts/build.js` fails a build where
 * it does).
 */
export function prewarmDiffEditor(): void {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  // On the page so the editor lays out at a real size, and out of sight so an
  // adopted window never shows it.
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:640px;height:320px;pointer-events:none;';

  let original: monaco.editor.ITextModel | null = null;
  let modified: monaco.editor.ITextModel | null = null;
  let editor: monaco.editor.IStandaloneDiffEditor | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let finished = false;

  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (timeout) clearTimeout(timeout);
    // The editor lets go of its models before they are disposed. The other
    // order throws from a disposal listener (see monacoConfig.ts).
    editor?.setModel(null);
    editor?.dispose();
    original?.dispose();
    modified?.dispose();
    host.remove();
  };

  try {
    document.body.appendChild(host);
    original = monaco.editor.createModel('warm\n', 'plaintext');
    modified = monaco.editor.createModel('warmer\n', 'plaintext');
    editor = monaco.editor.createDiffEditor(host, { readOnly: true, automaticLayout: false });
    editor.onDidUpdateDiff(finish);
    editor.setModel({ original, modified });
    timeout = setTimeout(finish, PREWARM_DIFF_TIMEOUT_MS);
  } catch (error) {
    finish();
    reportRendererFailure('pop_out', 'prewarm', error);
  }
}
