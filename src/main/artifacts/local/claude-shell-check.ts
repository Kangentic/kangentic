/**
 * Whether the page claude.ai draws an artifact in, its shell, still holds the artifact the way
 * `claude-artifact-frame.ts` reads it: a React artifact draws in the shell itself, and an HTML
 * one is a single `srcdoc` frame that fills it.
 *
 * A shell that draws nothing of its own around any other frame fits neither, so its copy is an
 * empty page. Two cases look like claude.ai's own and cannot be told from it, so nothing is sent:
 * a shell with no frame may hold a React artifact that has not drawn yet, and a shell that draws
 * something beside a frame may hold one that embeds a page. A React artifact that draws nothing
 * but an embedded page is reported by mistake, which the report's "one event proves nothing"
 * allows for.
 *
 * Only types load Electron here, so a browser test runs it. That is why the caller hands the report in.
 */

import type { WebContents, WebFrameMain } from 'electron';
import { within } from './board-frames';
import { SHELL_TITLE } from './claude-artifact-frame';
import type { ClaudeLayoutReport } from './claude-layout-report';

const ANSWER_TIMEOUT_MS = 5_000;

/** True when the page is claude.ai's shell around a frame that is not an HTML artifact's. */
const HOLDS_ANOTHER_FRAME_SCRIPT = `(() => {
  if (document.title.trim() !== ${JSON.stringify(SHELL_TITLE)}) return false;
  const frames = [...document.querySelectorAll('iframe')];
  if (frames.length === 0 || document.body.innerText.trim() !== '') return false;
  const drawn = [...document.querySelectorAll('svg, canvas, img, video, audio, input, button, textarea, select')];
  if (drawn.some((element) => element.getClientRects().length > 0)) return false;
  if (frames.length > 1 || !frames[0].hasAttribute('srcdoc')) return true;
  const box = frames[0].getBoundingClientRect();
  return box.width < innerWidth * 0.9 || box.height < innerHeight * 0.9;
})()`;

/** Reports a shell that holds its artifact in a new way. The copy goes on whatever it finds. */
export async function checkClaudeShell(guest: WebContents, content: WebFrameMain, report: ClaudeLayoutReport): Promise<void> {
  const holdsAnother = await within(ANSWER_TIMEOUT_MS, () => content.executeJavaScript(HOLDS_ANOTHER_FRAME_SCRIPT));
  if (holdsAnother === true && !guest.isDestroyed()) report('shell_layout');
}
