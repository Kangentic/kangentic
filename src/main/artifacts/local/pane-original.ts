/**
 * The page open in an agent's browser, as an artifact's Original (#1370 [60]):
 * the app's real page, saved as a still the agent copies and changes.
 *
 * It is read the way `kangentic_browser_query_dom` reads, at the observe tier, so
 * the page is never loaded again and the user keeps the pane. Its images are
 * fetched after the pane is let go.
 *
 * The browser is the caller's own. For a task's agent that is the task's Browser
 * pane. For a task's Design agent it is a hidden page of its own (#1517), which
 * is open only while a turn uses it, so a read that finds none opens it first:
 * on the last turn's page when that is a screen of the task's served build or no
 * build is ready, else on that build, else on the project's default. The answer
 * then carries a note, since nobody looked at the page before it was read.
 */

import { PAGE_ENTRY_FILE } from '../../../shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_FILE_BYTES, UNNAMED_ORIGINAL, cleanArtifactName } from '../../../shared/artifacts/local-artifacts';
import { isDesignAgentBrowserOwner } from '../../../shared/browser/browser-owner';
import { withGuest, type DriverError, type DriverResult } from '../../browser/browser-pane-driver';
import type { ResolvedBrowserAutomationConfig } from '../../browser/browser-automation-config';
import { openPaneForCallerTask } from '../../browser/browser-pane-opener';
import { boundedEvaluate } from '../../browser/cdp/bounded-evaluate';
import { linkBoardManifest, type OriginalInput } from './artifact-originals';
import { SERIALIZE_PAGE_SCRIPT, inlineFiles, isSerializedPage, kitFromPage, serializeKitScript, type PageKit } from './page-serializer';

export interface PaneOriginalRequest {
  projectId: string;
  callerSessionId?: string;
  /** The caller's task id, its Command Terminal's owner key, or its Design agent key. Undefined for a caller with none. */
  browserOwner: string | undefined;
  config: ResolvedBrowserAutomationConfig;
}

/** The address Play opens, or undefined for a page that is not on the web (a blank pane, a file). */
function webAddress(url: string): URL | undefined {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed : undefined;
}

interface PageRead {
  evaluated: Awaited<ReturnType<typeof boundedEvaluate>>;
  address: URL | undefined;
  session: Electron.Session;
  captureNote?: string;
}

/** What a capture says about the page it read. For the agent alone: no artifact keeps it. */
export interface CaptureNote {
  /** Present when the capture opened the page itself, or when the driver had something to tell the agent. */
  captureNote?: string;
}

/** A page that was read and is not one to save. The capture's note goes with it, since this answer replaces the capture. */
function notSaved(detail: string, captureNote: string | undefined): { ok: false; error: DriverError } {
  return { ok: false, error: { kind: 'page-not-saved', detail: [detail, captureNote].filter(Boolean).join(' ') } };
}

/** The read's page, with what the agent has to be told about it. */
function withCaptureNote(data: PageRead, notes: (string | undefined)[]): DriverResult<PageRead> {
  const captureNote = notes.filter(Boolean).join(' ');
  return { ok: true, data: captureNote ? { ...data, captureNote } : data };
}

/** What the agent is told when a capture opened the page: it may have been read before its content arrived. */
export const CAPTURE_OPENED_PAGE_NOTE =
  'No page was open, so this tool opened one and captured it as soon as it loaded. Check that the capture shows the screen you want and not a loading state. If it does not, get the page to that screen and call this tool again.';

/**
 * Run `script` in the caller's own browser, at the observe tier. A Design agent
 * with no page open gets its hidden page opened and is read once more: its page
 * closes at every turn's end, so "open it first" would be its answer on the
 * first capture of every turn. Any other caller's missing pane is its own to
 * open, since opening one changes what the task's Browser button shows.
 */
async function readOwnPage(request: PaneOriginalRequest, script: string): Promise<DriverResult<PageRead>> {
  const read = (): Promise<DriverResult<PageRead>> => withGuest(
    {
      selector: { projectId: request.projectId, callerSessionId: request.callerSessionId, callerTaskId: request.browserOwner },
      capability: 'observe',
      config: request.config,
    },
    async (webContents) => ({
      evaluated: await boundedEvaluate(webContents, script),
      address: webAddress(webContents.getURL()),
      session: webContents.session,
    }),
  );
  const first = await read();
  if (first.ok) return withCaptureNote(first.data, [first.note]);
  if (first.error.kind !== 'no-pane-open') return first;
  if (!request.browserOwner || !isDesignAgentBrowserOwner(request.browserOwner)) return first;
  const opened = await openPaneForCallerTask({
    projectId: request.projectId,
    callerSessionId: request.callerSessionId,
    callerTaskId: request.browserOwner,
    purpose: 'own-work',
    reason: 'reading the page to draw from',
    capability: 'navigate',
    config: request.config,
    forCapture: true,
  });
  if (!opened.ok) return { ok: false, error: opened.error };
  const second = await read();
  if (!second.ok) return second;
  return withCaptureNote(second.data, [CAPTURE_OPENED_PAGE_NOTE, opened.data.note, second.note]);
}

/**
 * Read the page into a design kit (#1488): its stylesheet, its markup and each element
 * `selectors` picks, in the order given. A page that cannot be read answers with the driver's own
 * error, for the agent.
 */
export async function kitFromPane(request: PaneOriginalRequest, selectors: readonly string[]): Promise<DriverResult<{ url: string; kit: PageKit } & CaptureNote>> {
  const read = await readOwnPage(request, serializeKitScript(selectors));
  if (!read.ok) return read;
  const { evaluated, address, session, captureNote } = read.data;
  if (!address) {
    return notSaved('Your browser shows no web page. Open the app\'s page in it first (kangentic_browser_open_pane), served from the current code.', captureNote);
  }
  const page = evaluated.value;
  if (evaluated.error !== null || !isSerializedPage(page)) {
    return notSaved(`The page in your browser could not be read${evaluated.error ? `: ${evaluated.error}` : '.'}`, captureNote);
  }
  return { ok: true, data: { url: address.href, kit: await kitFromPage(session, page), captureNote } };
}

/** Read the page. A page that cannot be read answers with the driver's own error, for the agent. */
export async function originalFromPane(request: PaneOriginalRequest): Promise<DriverResult<OriginalInput & CaptureNote>> {
  const read = await readOwnPage(request, SERIALIZE_PAGE_SCRIPT);
  if (!read.ok) return read;
  const { evaluated, address, session, captureNote } = read.data;
  if (!address) {
    return notSaved('Your browser shows no web page. Open the app\'s page in it first (kangentic_browser_open_pane), or pass path to a screenshot of the app.', captureNote);
  }
  const page = evaluated.value;
  if (evaluated.error !== null || !isSerializedPage(page)) {
    return notSaved(`The page in your browser could not be read${evaluated.error ? `: ${evaluated.error}` : '.'}`, captureNote);
  }
  const bytes = Buffer.from(await inlineFiles(session, page), 'utf8');
  if (bytes.length > MAX_ARTIFACT_FILE_BYTES) {
    return notSaved('That page is larger than 25 MB. Pass path to a screenshot of it instead.', captureNote);
  }
  const name = cleanArtifactName(page.title) ?? cleanArtifactName(address.hostname) ?? UNNAMED_ORIGINAL;
  return {
    ok: true,
    data: { name, kind: 'web', url: address.href, captured: true, files: [{ path: PAGE_ENTRY_FILE, bytes }, linkBoardManifest(name, page.width)], captureNote },
  };
}
