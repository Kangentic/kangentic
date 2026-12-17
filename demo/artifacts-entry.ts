/**
 * The Artifacts view's bridge methods a browser can answer the way main does, in place of the
 * mock's answers, which find nothing or copy nothing unless a UI spec sets them up:
 *
 * - `pickElement` runs main's pick script on a readable copy of the board (demo/board-pick.ts).
 * - `copyPicture` puts the board's picture main drew at capture time on the clipboard
 *   (demo/artifact-copy.ts).
 * - `window.__demoSendsRecordedNotes` tells the seed's Send whether a visitor's notes are the ones
 *   a recording pasted, through main's own note checks and formatter (demo/artifact-send.ts).
 *
 * Each module is fetched on first use, so a frame nobody picks, copies or sends on loads this
 * file and nothing else. The mock is a classic script that ran before any module, so its bridge
 * is here to wrap.
 */
import type { ElectronAPI } from '../src/shared/types';
import type { RecordedArtifactSend } from './artifact-send';

type LocalArtifactsBridge = ElectronAPI['localArtifacts'];

/** What the toast says when the browser will not let the page write the clipboard. */
const CLIPBOARD_REFUSED = 'Your browser did not let the demo use the clipboard.';
/** What the toast says for a board the capture drew no picture of. */
const NO_RECORDED_PICTURE = 'Copy image is not available in the demo for this board.';

const demoWindow = window as unknown as {
  electronAPI?: { localArtifacts?: Partial<LocalArtifactsBridge> };
  __demoArtifactPictures?: Record<string, string>;
  __demoSendsRecordedNotes?: (input: unknown, recorded: RecordedArtifactSend) => Promise<boolean>;
};

const bridge = demoWindow.electronAPI?.localArtifacts;
if (bridge) {
  const pickElement: LocalArtifactsBridge['pickElement'] = (webContentsId, frameUrl, x, y, width, height) => (
    import('./board-pick').then((module) => module.pickBoardElement(webContentsId, frameUrl, x, y, width, height))
  );
  bridge.pickElement = pickElement;

  const copyPicture: LocalArtifactsBridge['copyPicture'] = (_taskId, artifactId, _projectId, version, board, crop) => {
    const url = version === 'original' ? undefined : demoWindow.__demoArtifactPictures?.[`${artifactId}:${version}:${board}`];
    // Main would draw any board. The demo has only the pictures the capture recorded, and says so.
    if (!url) return Promise.reject(new Error(NO_RECORDED_PICTURE));
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return Promise.reject(new Error(CLIPBOARD_REFUSED));
    const picture = import('./artifact-copy').then((module) => module.boardPicture(url, crop));
    // Written now, inside the click's own task, with the picture still on its way: a browser that
    // asks for a user's gesture sees this one.
    return navigator.clipboard.write([new ClipboardItem({ 'image/png': picture })]).then(
      () => true,
      // A picture that failed to load or cut says why; anything else is the browser's refusal.
      (refusal: unknown) => picture.then(() => { throw new Error(CLIPBOARD_REFUSED, { cause: refusal }); }),
    );
  };
  bridge.copyPicture = copyPicture;

  demoWindow.__demoSendsRecordedNotes = (input, recorded) => (
    import('./artifact-send').then((module) => module.sendsRecordedNotes(input, recorded))
  );
}
