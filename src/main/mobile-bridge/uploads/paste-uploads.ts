/**
 * A phone's finished uploads as the text a desktop drop of the same files pastes into a session
 * (`useTerminalFileDrop`): each path as the session's agent names it, quoted for the session's shell, an image
 * given the agent's own image text, one packet per file. The pure parts are `src/shared/terminal-paste.ts`, the
 * renderer's drop's own helpers, so the two cannot drift.
 *
 * The one thing a drop does that this does not is re-encode an image the agent cannot attach as a PNG: main has no
 * decoder for every format Chromium reads. The phone sends a format agents attach (it converts HEIC to JPEG), and
 * any other image gets the agent's reference text, as a drop does when its conversion fails.
 */

import { placeFromStored, cliPathForTarget } from '../../agent/shared/cli-target';
import { agentRegistry } from '../../agent/agent-registry';
import type { IpcContext } from '../../ipc/ipc-context';
import type { SessionManager } from '../../pty/session-manager';
import { convertPathForShell, dropPastePackets, quoteForShell, resolveImagePasteText } from '../../../shared/terminal-paste';
import type { StagedUpload, UploadStore } from './upload-store';

export type UploadPacketsOutcome =
  | { kind: 'packets'; packets: string[]; bracketed: true }
  | { kind: 'not-on-host'; reason: string }
  | { kind: 'paste-mode-off' };

export type PasteUploadsOutcome = { kind: 'pasted' } | { kind: 'not-on-host'; reason: string } | { kind: 'paste-mode-off' };

/**
 * The packets that paste `uploads` into `sessionId`'s input. They are always bracketed: an agent turns bracketed
 * paste off while a permission prompt or a dialog has focus, and a path typed raw there (digits and all) can answer
 * it, so a program that turned it off is the outcome and nothing is pasted. A mode nothing reported yet brackets,
 * as every paste did before. For a session on an SSH host each upload is first copied there; one that cannot be is
 * the outcome, and nothing is pasted.
 */
export async function uploadPacketsForSession(
  sessionManager: Pick<SessionManager, 'getSessionPathContext' | 'getSessionAgentName' | 'bracketedPasteMode'>,
  store: Pick<UploadStore, 'agentPathFor'>,
  sessionId: string,
  uploads: readonly StagedUpload[],
  platform: string = process.platform,
): Promise<UploadPacketsOutcome> {
  if (sessionManager.bracketedPasteMode(sessionId) === false) return { kind: 'paste-mode-off' };
  const pathContext = sessionManager.getSessionPathContext(sessionId);
  const place = placeFromStored(pathContext?.cliTarget ?? null);
  // The host's shell reads a path pasted into a session there, not this computer's.
  const shellName = place?.kind === 'ssh' ? place.shellName : (pathContext?.shell ?? '');
  const agentName = sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  const capability = adapter
    ? { pastedImageNativeExtensions: adapter.pastedImageNativeExtensions, pastedImageReferenceTemplate: adapter.pastedImageReferenceTemplate }
    : undefined;

  const items: string[] = [];
  for (const upload of uploads) {
    const located = await store.agentPathFor(upload);
    if (located.kind === 'not-on-host') return located;
    let agentPath = located.agentPath;
    if (place?.kind === 'wsl') agentPath = cliPathForTarget(upload.localPath, place);
    else if (!place) agentPath = convertPathForShell(agentPath, shellName, platform);
    const quotedPath = quoteForShell(agentPath, shellName || undefined);
    items.push(upload.mediaType.startsWith('image/') ? resolveImagePasteText(quotedPath, agentPath, capability) : quotedPath);
  }
  // Asked again after the copies to a host, which can take seconds: a prompt the agent opened meanwhile refuses
  // the paste too. `PasteEngine.paste` watches no mode while it waits to write, so a prompt that opens in that
  // last wait is still pasted into.
  if (sessionManager.bracketedPasteMode(sessionId) === false) return { kind: 'paste-mode-off' };
  return { kind: 'packets', packets: dropPastePackets(items), bracketed: true };
}

/**
 * Paste finished uploads into a live session's input as a desktop drop does, and keep each for the agent. With no
 * `pasteText` the packets are pasted with no Enter; a caller that submits passes its own, which writes them ahead
 * of its text.
 */
export async function pasteUploadsIntoSession(
  context: Pick<IpcContext, 'sessionManager' | 'terminalSubmit'>,
  store: Pick<UploadStore, 'agentPathFor' | 'markPasted'>,
  sessionId: string,
  uploads: readonly StagedUpload[],
  pasteText?: (packets: string[], bracketed: boolean) => Promise<void>,
): Promise<PasteUploadsOutcome> {
  const outcome = await uploadPacketsForSession(context.sessionManager, store, sessionId, uploads);
  if (outcome.kind !== 'packets') return outcome;
  // Kept for the agent before the write: a paste that fails partway may still have reached the prompt.
  for (const upload of uploads) await store.markPasted(upload);
  if (pasteText) await pasteText(outcome.packets, outcome.bracketed);
  else await context.terminalSubmit.pasteContent(sessionId, outcome.packets, { bracketed: outcome.bracketed, source: 'mobile-bridge' });
  return { kind: 'pasted' };
}
