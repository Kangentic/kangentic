/**
 * Where a claude.ai artifact's page is, and what it is called.
 *
 * An artifact made in a chat is drawn inside a page of claude.ai's own, its
 * shell. A React artifact draws in the shell itself. An HTML one is a single
 * `srcdoc` frame that fills it, so a copy of the shell is an empty page with a box
 * where the artifact was. Both shells carry the same fixed title. Read from four
 * public artifacts on 2026-12-16.
 */

import type { WebContents, WebFrameMain } from 'electron';
import { cleanArtifactName } from '../../../shared/artifacts/local-artifacts';

/** The title of claude.ai's shell, whatever artifact is in it. */
export const SHELL_TITLE = 'Claude User Content';

/** Whether the page shows nothing of its own around a frame that fills it. */
const HOLDS_ONLY_A_FRAME_SCRIPT = `(() => {
  const frame = document.querySelector('iframe');
  if (!frame || document.body.innerText.trim() !== '') return false;
  const box = frame.getBoundingClientRect();
  return box.width >= innerWidth * 0.9 && box.height >= innerHeight * 0.9;
})()`;

/** The frame that draws the artifact: the one inside claude.ai's shell when the shell holds nothing else, else `content`. */
export async function claudeArtifactFrame(content: WebFrameMain): Promise<WebFrameMain> {
  const [inner, ...others] = content.frames;
  if (!inner || others.length > 0 || inner.url !== 'about:srcdoc') return content;
  return await content.executeJavaScript(HOLDS_ONLY_A_FRAME_SCRIPT) === true ? inner : content;
}

/** The artifact's name: its page's own title, or the one claude.ai's window shows when the page's is the shell's or empty. */
export function claudeArtifactName(pageTitle: string, guest: WebContents): string | null {
  const ownTitle = pageTitle.trim() === SHELL_TITLE ? null : cleanArtifactName(pageTitle);
  return ownTitle ?? cleanArtifactName(guest.getTitle().replace(/\s+-\s+Claude\s*$/, ''));
}
